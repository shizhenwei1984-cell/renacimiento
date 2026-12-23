import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const OWNER_MARKER_FILE = ".renacimiento-owner.json";

const PREFIX_RE = /^$|^[a-z0-9][a-z0-9_-]*$/;
const COMPONENT_RE = /^[a-z0-9_][a-z0-9_-]*$/;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

export function validateNameComponent(value, { allowEmpty = false, label = "name" } = {}) {
  if (typeof value !== "string") {
    return { ok: false, code: "INVALID_NAME_COMPONENT", reason: `${label} must be a string` };
  }
  if (allowEmpty && value === "") return { ok: true };
  if (value.includes("/") || value.includes("\\") || value.includes("..") || /[\x00-\x1f]/.test(value)) {
    return { ok: false, code: "INVALID_NAME_COMPONENT", reason: `${label} "${value}" contains forbidden path/control characters` };
  }
  const re = allowEmpty ? PREFIX_RE : COMPONENT_RE;
  if (!re.test(value) || WINDOWS_RESERVED_RE.test(value)) {
    return { ok: false, code: "INVALID_NAME_COMPONENT", reason: `${label} "${value}" violates safe component grammar` };
  }
  return { ok: true };
}

export function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export function formatPosixMode(mode) {
  return (mode & 0o777).toString(8).padStart(4, "0");
}

function isSymlink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Complete destructive inventory of every directory, file, mode, and symlink inside rootDir.
 * NEVER skips .git, node_modules, or nested marker files!
 * Only skips the root-level OWNER_MARKER_FILE itself.
 */
export function inventoryTree(rootDir) {
  const entries = {};
  const symlinks = [];

  function walk(cur) {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, entry.name);
      const rel = path.relative(rootDir, full).replaceAll(path.sep, "/");
      if (rel === OWNER_MARKER_FILE) continue;
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        symlinks.push(rel);
        continue;
      }
      const mode = formatPosixMode(st.mode);
      if (st.isDirectory()) {
        entries[rel] = { kind: "dir", mode };
        walk(full);
      } else if (st.isFile()) {
        entries[rel] = { kind: "file", sha256: sha256File(full), mode };
      } else {
        symlinks.push(`special:${rel}`);
      }
    }
  }
  walk(rootDir);
  return { entries, symlinks };
}

/**
 * Legacy-compatible hash map helper (preserves Slice 1 exports).
 */
export function hashTreeFiles(rootDir) {
  const { entries } = inventoryTree(rootDir);
  const out = {};
  for (const [rel, meta] of Object.entries(entries)) {
    if (meta.kind === "file") out[rel] = meta.sha256;
  }
  return out;
}

export function copyTreePreservingMode(srcDir, dstDir, { skipNames = new Set(["node_modules", ".git"]) } = {}) {
  const srcStat = fs.lstatSync(srcDir);
  fs.mkdirSync(dstDir, { recursive: true });
  fs.chmodSync(dstDir, srcStat.mode & 0o777);
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (skipNames.has(entry.name)) continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink()) {
      const err = new Error(`Refused symlink while copying tree: ${src}`);
      err.code = "SYMLINK_COLLISION";
      throw err;
    }
    if (st.isDirectory()) {
      copyTreePreservingMode(src, dst, { skipNames });
    } else if (st.isFile()) {
      fs.copyFileSync(src, dst);
      fs.chmodSync(dst, st.mode & 0o777);
    }
  }
}

export function inspectTargetSafety(
  destDir,
  expectedAdapterId,
  expectedPrefix,
  { expectedInstallMode = null, expectedProfile = null } = {}
) {
  if (!fs.existsSync(destDir) && !isSymlink(destDir)) {
    return { ok: true, state: "absent" };
  }
  if (isSymlink(destDir)) {
    return { ok: false, code: "SYMLINK_COLLISION", reason: `Refusing symlink target: ${destDir}` };
  }
  const markerPath = path.join(destDir, OWNER_MARKER_FILE);
  if (!fs.existsSync(markerPath) || isSymlink(markerPath)) {
    return { ok: false, code: "FOREIGN_COLLISION", reason: `Refusing foreign-owned target without marker: ${destDir}` };
  }

  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  } catch {
    return { ok: false, code: "CORRUPT_MARKER", reason: `Corrupt ownership marker at ${markerPath}` };
  }

  if (marker.schemaVersion !== 2) {
    return { ok: false, code: "CORRUPT_MARKER", reason: `Unsupported marker schemaVersion=${marker.schemaVersion} at ${markerPath}` };
  }

  const adapterMatches = (marker.adapterId ?? null) === (expectedAdapterId ?? null);
  const modeMatches = !expectedInstallMode || marker.installMode === expectedInstallMode;
  const profileMatches = (marker.profile ?? null) === (expectedProfile ?? null);
  if (!adapterMatches || marker.prefix !== expectedPrefix || !modeMatches || !profileMatches) {
    return {
      ok: false,
      code: "FOREIGN_COLLISION",
      reason: `Target owned by mode=${marker.installMode}/adapter=${marker.adapterId}/prefix=${marker.prefix}/profile=${marker.profile}`,
    };
  }

  const { entries: actualEntries, symlinks } = inventoryTree(destDir);
  if (symlinks.length > 0) {
    return {
      ok: false,
      code: "SYMLINK_COLLISION",
      reason: `Unexpected nested symlink(s) inside owned target: ${symlinks.join(", ")}`,
    };
  }

  const expectedEntries = marker.entries ?? {};
  const allKeys = new Set([...Object.keys(actualEntries), ...Object.keys(expectedEntries)]);
  for (const k of allKeys) {
    const a = actualEntries[k];
    const e = expectedEntries[k];
    if (!a || !e) {
      return {
        ok: false,
        code: "USER_EDITED_TARGET",
        reason: `Unexpected or missing path "${k}" inside owned target ${destDir}`,
      };
    }
    if (a.kind !== e.kind || a.mode !== e.mode || a.sha256 !== e.sha256) {
      return {
        ok: false,
        code: "USER_EDITED_TARGET",
        reason: `Modified file/mode "${k}" (expected mode=${e.mode}, got mode=${a.mode}) in ${destDir}`,
      };
    }
  }

  return { ok: true, state: "owned_clean", marker };
}

export function writeOwnershipMarker(
  destDir,
  {
    installMode = "pinned",
    adapterId = null,
    includedAdapters = [],
    prefix = "",
    profile = null,
    canonicalName,
    distributionMode,
    bundleRevision,
    installId = null,
  }
) {
  const { entries, symlinks } = inventoryTree(destDir);
  if (symlinks.length > 0) {
    const err = new Error(`Cannot mark directory containing symlinks: ${symlinks.join(", ")}`);
    err.code = "SYMLINK_COLLISION";
    throw err;
  }
  const marker = {
    schemaVersion: 2,
    installMode,
    adapterId,
    includedAdapters: [...includedAdapters],
    prefix,
    profile,
    canonicalName,
    distributionMode,
    bundleRevision,
    installId,
    entries,
  };
  fs.writeFileSync(path.join(destDir, OWNER_MARKER_FILE), JSON.stringify(marker, null, 2) + "\n", {
    encoding: "utf8",
    mode: 0o644,
  });
  return marker;
}
