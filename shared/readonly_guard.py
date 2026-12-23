#!/usr/bin/env python3
"""Dual-layer read-only audit guard for read_only_audited operations.

Captures and verifies a deterministic snapshot of an exact Git worktree root:
- HEAD commit SHA
- staged index digest
- tracked file type, symlink target, executable bit, and semantic content digest
- non-ignored untracked files/symlinks (including files inside nested Git repos)

Gitignored files are explicitly outside this audit scope; therefore this script
provides detection (read_only_audited), NOT preventive confinement (read_only_enforced).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import stat
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List


def run_git(repo: Path, args: List[str]) -> bytes:
    proc = subprocess.run(
        ["git", "--no-optional-locks", "-C", str(repo), *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"git {' '.join(args)} failed (rc={proc.returncode}): {proc.stderr.decode('utf-8', 'replace').strip()}"
        )
    return proc.stdout


def resolve_exact_worktree_root(repo: Path) -> Path:
    resolved = repo.resolve()
    top = run_git(resolved, ["rev-parse", "--show-toplevel"]).decode("utf-8").strip()
    top_resolved = Path(top).resolve()
    if resolved != top_resolved:
        raise ValueError(f"--repo must be the exact git worktree root ({top_resolved}), got {resolved}")
    return top_resolved


def hash_path_entry(full: Path) -> Dict[str, Any]:
    if not full.exists() and not full.is_symlink():
        return {"kind": "missing"}
    st = os.lstat(full)
    if stat.S_ISLNK(st.st_mode):
        return {"kind": "symlink", "target": os.readlink(full)}
    if stat.S_ISDIR(st.st_mode):
        return {"kind": "dir"}
    h = hashlib.sha256()
    with open(full, "rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return {
        "kind": "file",
        "exec": bool(st.st_mode & 0o111),
        "sha256": h.hexdigest(),
    }


def collect_nested_repo_entries(repo: Path, nested_root: Path) -> Dict[str, Any]:
    entries: Dict[str, Any] = {}
    for dp, dn, fn in os.walk(nested_root):
        dn[:] = sorted(d for d in dn if d != ".git")
        for name in sorted(fn):
            full = Path(dp) / name
            rel = full.relative_to(repo).as_posix()
            entries[rel] = hash_path_entry(full)
    return entries


def build_snapshot(repo: Path) -> Dict[str, Any]:
    root = resolve_exact_worktree_root(repo)
    try:
        head = run_git(root, ["rev-parse", "HEAD"]).decode("utf-8").strip()
    except RuntimeError:
        head = "UNBORN"

    index_tree = run_git(root, ["ls-files", "-s", "-z"])
    index_sha = hashlib.sha256(index_tree).hexdigest()

    tracked_raw = run_git(root, ["ls-files", "-z"]).split(b"\0")
    tracked: Dict[str, Any] = {}
    for raw in tracked_raw:
        if not raw:
            continue
        rel = raw.decode("utf-8", "surrogateescape")
        tracked[rel] = hash_path_entry(root / rel)

    # Non-ignored untracked entries (including nested repos as directories)
    untracked_raw = run_git(root, ["ls-files", "--others", "--exclude-standard", "-z"]).split(b"\0")
    untracked: Dict[str, Any] = {}
    for raw in untracked_raw:
        if not raw:
            continue
        rel = raw.decode("utf-8", "surrogateescape")
        full = root / rel
        if full.is_dir() and not full.is_symlink():
            untracked.update(collect_nested_repo_entries(root, full))
        else:
            untracked[rel] = hash_path_entry(full)

    # Also walk any nested git repositories not listed by --others (e.g., directories containing .git)
    for dp, dn, _ in os.walk(root):
        cur = Path(dp)
        if cur != root and (cur / ".git").exists():
            # Check whether nested repo itself is gitignored
            rel_dir = cur.relative_to(root).as_posix()
            ign = subprocess.run(
                ["git", "--no-optional-locks", "-C", str(root), "check-ignore", "-q", rel_dir],
                check=False,
            )
            if ign.returncode != 0:
                untracked.update(collect_nested_repo_entries(root, cur))
            dn[:] = []
            continue
        dn[:] = sorted(d for d in dn if d != ".git")

    payload = {
        "schemaVersion": 1,
        "head": head,
        "indexSha256": index_sha,
        "tracked": tracked,
        "untracked": untracked,
    }
    digest = hashlib.sha256(
        json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    payload["sourceDigest"] = f"sha256:{digest}"
    return payload


def diff_snapshots(before: Dict[str, Any], after: Dict[str, Any]) -> List[str]:
    diffs: List[str] = []
    if before.get("head") != after.get("head"):
        diffs.append(f"HEAD changed: {before.get('head')} -> {after.get('head')}")
    if before.get("indexSha256") != after.get("indexSha256"):
        diffs.append("staged index changed")
    for section in ("tracked", "untracked"):
        b_map = before.get(section, {})
        a_map = after.get(section, {})
        for k in sorted(set(b_map.keys()) | set(a_map.keys())):
            if b_map.get(k) != a_map.get(k):
                diffs.append(f"{section} mutation: {k}")
    return diffs


def main() -> int:
    parser = argparse.ArgumentParser(description="Read-only git worktree audit guard")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_snap = sub.add_parser("snapshot")
    p_snap.add_argument("--repo", required=True)
    p_snap.add_argument("--out", required=True)

    p_ver = sub.add_parser("verify")
    p_ver.add_argument("--repo", required=True)
    p_ver.add_argument("--snapshot", required=True)

    args = parser.parse_args()
    try:
        if args.cmd == "snapshot":
            snap = build_snapshot(Path(args.repo))
            out = Path(args.out)
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_text(json.dumps(snap, indent=2, sort_keys=True) + "\n", encoding="utf-8")
            print(snap["sourceDigest"])
            return 0

        if args.cmd == "verify":
            before = json.loads(Path(args.snapshot).read_text(encoding="utf-8"))
            after = build_snapshot(Path(args.repo))
            diffs = diff_snapshots(before, after)
            if diffs:
                print("READONLY_VIOLATION:", file=sys.stderr)
                for d in diffs[:50]:
                    print(f"  - {d}", file=sys.stderr)
                return 1
            print("OK")
            return 0
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    return 2


if __name__ == "__main__":
    sys.exit(main())
