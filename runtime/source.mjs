import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

function git(cwd, args, { encoding = "utf8" } = {}) {
  return execFileSync("git", args, {
    cwd,
    encoding,
    maxBuffer: 50 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function isExcludedPath(absPath, normalizedExcluded) {
  const target = path.resolve(absPath);
  for (const ex of normalizedExcluded) {
    const rel = path.relative(ex, target);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

function checkUnsupportedShapes(repoRoot, normalizedExcluded) {
  // 1. Unmerged index entries
  const unmerged = git(repoRoot, ["ls-files", "-u"]).trim();
  if (unmerged) {
    return { ok: false, code: "SOURCE_SHAPE_UNSUPPORTED", reason: "Repository has unmerged index entries" };
  }
  // 2. Submodules (gitlink mode 160000 in index)
  const stage = git(repoRoot, ["ls-files", "--stage"]);
  if (stage.split("\n").some((line) => line.startsWith("160000 "))) {
    return { ok: false, code: "SOURCE_SHAPE_UNSUPPORTED", reason: "Repository contains git submodules" };
  }
  // 3. Nested .git directories inside working tree (outside excluded registry-owned paths)
  const stack = [path.resolve(repoRoot)];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.name === ".git") {
        if (dir !== path.resolve(repoRoot)) {
          return { ok: false, code: "SOURCE_SHAPE_UNSUPPORTED", reason: `Nested git repo detected: ${full}` };
        }
        continue;
      }
      if (isExcludedPath(full, normalizedExcluded)) continue;
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        stack.push(full);
      }
    }
  }
  return { ok: true };
}

function listNonIgnoredUntracked(repoRoot, normalizedExcluded) {
  const raw = git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"], { encoding: "buffer" });
  const parts = raw.toString("utf8").split("\0").filter(Boolean).sort();
  return parts.filter((rel) => !isExcludedPath(path.join(repoRoot, rel), normalizedExcluded));
}

export function computeSourceDigest(repoRoot, { excludedPaths = [] } = {}) {
  const absRoot = path.resolve(repoRoot);
  const normalizedExcluded = excludedPaths.map((p) => path.resolve(p));
  const headSha = git(absRoot, ["rev-parse", "HEAD"]).trim();
  const stagedPatch = git(absRoot, ["diff", "--cached", "--binary"], { encoding: "buffer" });
  const unstagedPatch = git(absRoot, ["diff", "--binary"], { encoding: "buffer" });
  const untracked = listNonIgnoredUntracked(absRoot, normalizedExcluded);

  const hash = crypto.createHash("sha256");
  hash.update(`head:${headSha}\n`);
  hash.update("staged:\n");
  hash.update(stagedPatch);
  hash.update("\nunstaged:\n");
  hash.update(unstagedPatch);
  hash.update("\nuntracked:\n");

  for (const rel of untracked) {
    const full = path.join(absRoot, rel);
    const lst = fs.lstatSync(full);
    if (lst.isSymbolicLink()) {
      hash.update(`symlink:${rel}->${fs.readlinkSync(full)}\n`);
    } else if (lst.isFile()) {
      const mode = (lst.mode & 0o777).toString(8).padStart(4, "0");
      hash.update(`file:${rel}:${mode}:`);
      hash.update(fs.readFileSync(full));
      hash.update("\n");
    }
  }

  const dirty = stagedPatch.length > 0 || unstagedPatch.length > 0 || untracked.length > 0;
  return {
    gitRoot: absRoot,
    headSha,
    scope: dirty ? "dirty_working_tree" : "clean_head",
    sourceDigest: `sha256:${hash.digest("hex")}`,
    stagedPatch,
    unstagedPatch,
    untracked,
  };
}

/**
 * Prepares an external source copy with:
 * - git clone --no-hardlinks + origin remote removed
 * - separate staged (--index) and unstaged patch application
 * - non-ignored untracked files/symlinks/modes copied
 * - EXCLUDING ONLY validated registry-owned install paths passed in `excludedPaths`
 * - triple-checked sourceDigest equality
 */
export function prepareExternalSourceCopy({ repoRoot, destDir, excludedPaths = [] }) {
  const absRoot = path.resolve(repoRoot);
  const normalizedExcluded = excludedPaths.map((p) => path.resolve(p));

  const shape = checkUnsupportedShapes(absRoot, normalizedExcluded);
  if (!shape.ok) return shape;

  const expected = computeSourceDigest(absRoot, { excludedPaths: normalizedExcluded });

  fs.mkdirSync(path.dirname(path.resolve(destDir)), { recursive: true });
  execFileSync("git", ["clone", "--no-hardlinks", "--quiet", absRoot, destDir], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  git(destDir, ["remote", "remove", "origin"]);
  git(destDir, ["checkout", "--quiet", "--detach", expected.headSha]);

  if (expected.stagedPatch.length > 0) {
    execFileSync("git", ["apply", "--index", "--binary", "--whitespace=nowarn"], {
      cwd: destDir,
      input: expected.stagedPatch,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }
  if (expected.unstagedPatch.length > 0) {
    execFileSync("git", ["apply", "--binary", "--whitespace=nowarn"], {
      cwd: destDir,
      input: expected.unstagedPatch,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  for (const rel of expected.untracked) {
    const src = path.join(absRoot, rel);
    const dst = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const lst = fs.lstatSync(src);
    if (lst.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(src), dst);
    } else if (lst.isFile()) {
      fs.copyFileSync(src, dst);
      fs.chmodSync(dst, lst.mode & 0o777);
    }
  }

  const actual = computeSourceDigest(destDir, { excludedPaths: [] });
  if (actual.sourceDigest !== expected.sourceDigest || actual.headSha !== expected.headSha) {
    return {
      ok: false,
      code: "SOURCE_DIGEST_MISMATCH",
      reason: `Copy digest mismatch: expected ${expected.sourceDigest}, got ${actual.sourceDigest}`,
    };
  }

  return {
    ok: true,
    code: null,
    gitRoot: path.resolve(destDir),
    headSha: actual.headSha,
    scope: actual.scope,
    sourceDigest: actual.sourceDigest,
  };
}
