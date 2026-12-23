#!/usr/bin/env python3
"""Verify that renacimiento skills and docs are free of Cursor/Claude harness
coupling and hardcoded model specifications, and that frontmatter and relative
markdown links are valid.
"""

from __future__ import annotations

import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

FORBIDDEN_PATHS = [
    ".cursor-plugin",
    "docs/harness",
    "automations/benny",
    "agents",
    "skills/setup-pstack",
    "skills/make-bot-ui",
]

FORBIDDEN_FRONTMATTER_KEYS = {"icon", "color", "paths", "is_background", "model"}

# Patterns checked across skills/, docs/, and README.md
HARNESS_RULES: list[tuple[str, re.Pattern[str]]] = [
    ("cursor_claude_paths", re.compile(
        r"(?i)(\.cursor/|~/.cursor|\.claude/|~/.claude|pstack-models\.mdc|pstack-models\.md|"
        r"agent-transcripts|plugins/cache|Application Support/Cursor|@cursor-skill/|harness/pstack)"
    )),
    ("cursor_claude_tools", re.compile(
        r"(\bsubagent_type\b|\bgeneralPurpose\b|\bgeneral-purpose\b|\bpoteto-agent\b|"
        r"\bAskQuestion\b|\bAskUserQuestion\b|\bTodoWrite\b|\brun_in_background\b|"
        r"\bcloud_base_branch\b|\bfile_attachments\b|readonly:\s*true|"
        r"environment:\s*\"?(?:cloud|local)\"?|\bSendToUser\b|\bupdate_state\b|"
        r"\bTask\s+(?:tool|subagent|call|spawn)\b|Spawn\s+`?Task`?|\btodolist\s+tool\b)"
    )),
    ("cursor_platform_features", re.compile(
        r"(?i)(cursor-team-kit|/deslop\b|\bcontrol-ui\b|\bcontrol-cli\b|(?<![a-zA-Z0-9_-])/loop\b|"
        r"/create-skill\b|built-in\s+`?create-skill`?|/add-plugin\b|api2\.cursor\.sh|"
        r"Cursor\s+cloud|Custom\s+Mode|Plan\s+Mode|Agents\s+Window|\bBugbot\b|"
        r"\bGrok\s+Bot\b|/pstack:|/visualize\b|\borigin\s+pr\b|Cursor\s+Project|"
        r"Cursor'?s\s+built-in|Cursor'?s\s+skills\s+docs|Cursor'?s\s+`/loop`|"
        r"restart\s+Cursor|in\s+a\s+Cursor\s+chat|in\s+Claude\s+Code|"
        r"Claude\s+Code\s+(?:adapter|prefixes|installs|leaves))"
    )),
    ("hardcoded_models", re.compile(
        r"(?i)(claude-(?:opus|fable|sonnet|haiku)[a-z0-9-]*|gemini-[0-9a-z-]+|grok-[a-z0-9-]+|"
        r"\bOpus\s+5\.5\b|\bFable\s+5\.2\b|\bGemini\s+4\s+Neon\b|"
        r"\b(?:xhigh|high|medium|low)-fast\b|\binherit-parent\b|\bpstack-models\b|"
        r"/setup-pstack\b|\bsetup-pstack\b|"
        r"Pick each subagent's reasoning level for the job, per the Subagents section)"
    )),
]

# Files/directories exempt from prose harness scan:
# - statechart test fixtures & lean/tla code
# - watch-pr GitHub PR bot parser (parses GitHub PR comments, not a local agent harness)
SCAN_EXCLUDE_PREFIXES = (
    "skills/statechart/scripts/test/",
    "skills/poteto-mode/scripts/watch-pr/",
)

# Attribution-only allowlist (MIT upstream license attribution in README.md)
ATTRIBUTION_ALLOW_FILES = {"README.md"}
ATTRIBUTION_LINE_RE = re.compile(r"github\.com/cursor/plugins/tree/main/pstack|cursor/plugins.*commit")

MD_LINK_RE = re.compile(r"!?\[[^\]]*\]\(([^)]+)\)")


def iter_target_files() -> list[Path]:
    files: list[Path] = []
    for base in ("skills", "docs"):
        p = ROOT / base
        if not p.exists():
            continue
        for dp, dn, fn in os.walk(p):
            dn[:] = [d for d in dn if d not in {".git", "node_modules"}]
            for f in sorted(fn):
                full = Path(dp) / f
                rel = full.relative_to(ROOT).as_posix()
                if any(rel.startswith(pref) for pref in SCAN_EXCLUDE_PREFIXES):
                    continue
                if full.suffix in {".md", ".sh", ".json", ".yaml", ".yml"}:
                    files.append(full)
    readme = ROOT / "README.md"
    if readme.exists():
        files.append(readme)
    return sorted(files)


def check_forbidden_paths() -> list[str]:
    errors: list[str] = []
    for rel in FORBIDDEN_PATHS:
        if (ROOT / rel).exists():
            errors.append(f"[forbidden-path] {rel} still exists")
    return errors


def check_frontmatter() -> list[str]:
    errors: list[str] = []
    skills_dir = ROOT / "skills"
    if not skills_dir.exists():
        return ["[frontmatter] skills/ directory missing"]
    for entry in sorted(skills_dir.iterdir()):
        if not entry.is_dir():
            continue
        skill_md = entry / "SKILL.md"
        if not skill_md.exists():
            errors.append(f"[frontmatter] missing {skill_md.relative_to(ROOT)}")
            continue
        text = skill_md.read_text(encoding="utf-8")
        m = re.match(r"^---\n(.*?)\n---", text, re.S)
        if not m:
            errors.append(f"[frontmatter] {skill_md.relative_to(ROOT)} missing YAML frontmatter")
            continue
        fm_lines = m.group(1).splitlines()
        kv: dict[str, str] = {}
        for line in fm_lines:
            if ":" in line and not line.startswith((" ", "\t")):
                k, v = line.split(":", 1)
                kv[k.strip()] = v.strip()
        if kv.get("name") != entry.name:
            errors.append(
                f"[frontmatter] {skill_md.relative_to(ROOT)} name={kv.get('name')!r} != dir {entry.name!r}"
            )
        if not kv.get("description"):
            errors.append(f"[frontmatter] {skill_md.relative_to(ROOT)} missing description")
        bad_keys = sorted(FORBIDDEN_FRONTMATTER_KEYS & set(kv.keys()))
        if bad_keys:
            errors.append(
                f"[frontmatter] {skill_md.relative_to(ROOT)} has harness-only keys: {', '.join(bad_keys)}"
            )
    return errors


def check_harness_patterns(files: list[Path]) -> list[str]:
    errors: list[str] = []
    for path in files:
        rel = path.relative_to(ROOT).as_posix()
        text = path.read_text(encoding="utf-8", errors="ignore")
        for lineno, line in enumerate(text.splitlines(), 1):
            if rel in ATTRIBUTION_ALLOW_FILES and ATTRIBUTION_LINE_RE.search(line):
                continue
            for rule_name, regex in HARNESS_RULES:
                for m in regex.finditer(line):
                    errors.append(f"[{rule_name}] {rel}:{lineno}: matched {m.group(0)!r}")
    return errors


def check_markdown_links(files: list[Path]) -> list[str]:
    errors: list[str] = []
    for path in files:
        if path.suffix != ".md":
            continue
        rel = path.relative_to(ROOT).as_posix()
        text = path.read_text(encoding="utf-8", errors="ignore")
        in_fence = False
        for lineno, line in enumerate(text.splitlines(), 1):
            if line.strip().startswith("```"):
                in_fence = not in_fence
                continue
            if in_fence:
                continue
            for m in MD_LINK_RE.finditer(line):
                raw_target = m.group(1).strip()
                if (
                    not raw_target
                    or raw_target.startswith(("http://", "https://", "mailto:", "#"))
                    or "<" in raw_target
                    or ">" in raw_target
                ):
                    continue
                target_path = raw_target.split("#", 1)[0].split("?", 1)[0]
                if not target_path:
                    continue
                resolved = (path.parent / target_path).resolve()
                if not resolved.exists():
                    errors.append(f"[broken-link] {rel}:{lineno}: {raw_target}")
    return errors


def main() -> int:
    files = iter_target_files()
    errors: list[str] = []
    errors.extend(check_forbidden_paths())
    errors.extend(check_frontmatter())
    errors.extend(check_harness_patterns(files))
    errors.extend(check_markdown_links(files))

    if errors:
        print(f"FAIL: {len(errors)} violation(s) found across {len(files)} scanned files:")
        for e in errors[:80]:
            print(f"  {e}")
        if len(errors) > 80:
            print(f"  ... (+{len(errors) - 80} more)")
        return 1

    print(f"PASS: 0 violations across {len(files)} scanned files (frontmatter, harness/model rules, links).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
