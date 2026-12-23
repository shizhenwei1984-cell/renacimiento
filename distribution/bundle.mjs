import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { discoverManifests } from "../runtime/discovery.mjs";
import { countRefs, withFileLock, writeFileAtomic } from "../runtime/refs.mjs";
import { copyTreePreservingMode, inventoryTree } from "./safety.mjs";

const BUNDLE_TOP_DIRS = [
  "skills",
  "shared",
  "contracts",
  "runtime",
  "distribution",
  "cli",
  "bin",
  "scripts",
];
const BUNDLE_TOP_FILES = ["README.md", "LICENSE", "NOTICE.md", "package.json"];

/**
 * Verifies an immutable bundle against BOTH missing/modified files AND extra user-added files (C04).
 */
export function verifyImmutableBundle(bundleRoot) {
  const manifestPath = path.join(bundleRoot, "bundle-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, code: "CORRUPT_MARKER", reason: `Missing bundle-manifest.json at ${bundleRoot}` };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch {
    return { ok: false, code: "CORRUPT_MARKER", reason: `Corrupt bundle-manifest.json at ${bundleRoot}` };
  }
  const { entries, symlinks } = inventoryTree(bundleRoot);
  if (symlinks.length > 0) {
    return { ok: false, code: "SYMLINK_COLLISION", reason: `Symlink inside bundle: ${symlinks.join(", ")}` };
  }
  const expected = manifest.entries ?? {};
  const allKeys = new Set([...Object.keys(expected), ...Object.keys(entries)]);
  for (const rel of allKeys) {
    if (rel === "bundle-manifest.json") continue;
    const exp = expected[rel];
    const act = entries[rel];
    if (!exp || !act) {
      return {
        ok: false,
        code: "USER_EDITED_TARGET",
        reason: exp ? `Bundle missing file/dir "${rel}"` : `Bundle contains unexpected user-added file/dir "${rel}"`,
      };
    }
    if (act.kind !== exp.kind || act.mode !== exp.mode || act.sha256 !== exp.sha256) {
      return { ok: false, code: "USER_EDITED_TARGET", reason: `Bundle drifted at ${rel}` };
    }
  }
  return { ok: true, manifest };
}

/**
 * Stages an immutable content-addressed bundle preserving the exact repo directory tree
 * so all 300/300 relative links remain intact (fixes B1) and packed CLI can run `verify` (C25).
 */
export function buildImmutableBundle({
  repoRoot,
  bundlesParentDir,
  adapterId = null,
  explicitRevision = null,
}) {
  fs.mkdirSync(bundlesParentDir, { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(bundlesParentDir, ".rn-bundle-stage-"));

  try {
    for (const dir of BUNDLE_TOP_DIRS) {
      const src = path.join(repoRoot, dir);
      if (fs.existsSync(src)) {
        copyTreePreservingMode(src, path.join(stageDir, dir));
      }
    }
    const guideSrc = path.join(repoRoot, "docs", "guide");
    if (fs.existsSync(guideSrc)) {
      fs.mkdirSync(path.join(stageDir, "docs"), { recursive: true });
      copyTreePreservingMode(guideSrc, path.join(stageDir, "docs", "guide"));
    }
    for (const file of BUNDLE_TOP_FILES) {
      const src = path.join(repoRoot, file);
      if (fs.existsSync(src)) {
        const st = fs.lstatSync(src);
        fs.copyFileSync(src, path.join(stageDir, file));
        fs.chmodSync(path.join(stageDir, file), st.mode & 0o777);
      }
    }

    const { manifests } = discoverManifests(repoRoot, { includeFixtures: Boolean(adapterId) });
    const includedAdapters = [];
    fs.mkdirSync(path.join(stageDir, "adapters"), { recursive: true });
    for (const [id, entry] of manifests.entries()) {
      if (adapterId ? id !== adapterId : id.startsWith("_")) continue;
      copyTreePreservingMode(entry.dir, path.join(stageDir, "adapters", id));
      includedAdapters.push(id);
    }
    includedAdapters.sort();

    const { entries } = inventoryTree(stageDir);
    const contentDigest = crypto
      .createHash("sha256")
      .update(JSON.stringify(entries))
      .digest("hex");
    const bundleRevision = explicitRevision || `rev-${contentDigest.slice(0, 16)}`;

    const manifestDoc = {
      schemaVersion: 2,
      bundleRevision,
      contentDigest: `sha256:${contentDigest}`,
      includedAdapters,
      entries,
    };
    writeFileAtomic(path.join(stageDir, "bundle-manifest.json"), JSON.stringify(manifestDoc, null, 2) + "\n", {
      mode: 0o644,
    });

    const finalDir = path.join(bundlesParentDir, bundleRevision);
    if (fs.existsSync(finalDir)) {
      // Never reuse a tampered existing bundle silently (C04)
      const check = verifyImmutableBundle(finalDir);
      fs.rmSync(stageDir, { recursive: true, force: true });
      if (!check.ok) {
        const err = new Error(`Refused to reuse tampered bundle at ${finalDir}: ${check.reason}`);
        err.code = check.code;
        throw err;
      }
    } else {
      fs.renameSync(stageDir, finalDir);
    }

    return {
      bundleRevision,
      bundleRoot: finalDir,
      contentDigest: manifestDoc.contentDigest,
      includedAdapters,
    };
  } catch (err) {
    if (fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Garbage-collects unreferenced, unedited bundles while retaining the immediately previous generation.
 * Never deletes any bundle that has extra user-added files or modifications (C04).
 */
export function garbageCollectBundles(dataRoot, { bundlesParentDir = path.join(dataRoot, "bundles"), keepPrevious = 1 } = {}) {
  const lockPath = path.join(dataRoot, ".store.lock");
  return withFileLock(lockPath, () => {
    if (!fs.existsSync(bundlesParentDir)) return { removed: [] };
    const dirs = fs
      .readdirSync(bundlesParentDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => {
        const full = path.join(bundlesParentDir, e.name);
        return { rev: e.name, full, mtimeMs: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    const zeroRef = dirs.filter((d) => countRefs(dataRoot, d.rev) === 0);
    const toDelete = zeroRef.slice(keepPrevious);
    const removed = [];
    for (const d of toDelete) {
      const check = verifyImmutableBundle(d.full);
      if (!check.ok) continue;
      fs.rmSync(d.full, { recursive: true, force: true });
      removed.push(d.rev);
    }
    return { removed };
  });
}
