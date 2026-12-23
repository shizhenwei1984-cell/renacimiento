import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const OWNER_MARKER_FILE = ".renacimiento-owner.json";

export function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function hashTreeFiles(rootDir) {
  const hashes = {};
  function walk(cur) {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === OWNER_MARKER_FILE || entry.name === "node_modules" || entry.name === ".git") {
        continue;
      }
      const full = path.join(cur, entry.name);
      const rel = path.relative(rootDir, full).replaceAll(path.sep, "/");
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        hashes[rel] = `symlink:${fs.readlinkSync(full)}`;
      } else if (st.isDirectory()) {
        walk(full);
      } else {
        hashes[rel] = sha256File(full);
      }
    }
  }
  walk(rootDir);
  return hashes;
}

export function copyTreePreservingMode(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(src), dst);
    } else if (st.isDirectory()) {
      copyTreePreservingMode(src, dst);
    } else {
      fs.copyFileSync(src, dst);
      fs.chmodSync(dst, st.mode);
    }
  }
}

export function inspectTargetSafety(destDir, expectedAdapterId, expectedPrefix) {
  if (!fs.existsSync(destDir) && !isSymlink(destDir)) {
    return { ok: true, state: "absent" };
  }
  if (isSymlink(destDir)) {
    return { ok: false, code: "SYMLINK_COLLISION", reason: `Refusing symlink target: ${destDir}` };
  }
  const markerPath = path.join(destDir, OWNER_MARKER_FILE);
  if (!fs.existsSync(markerPath)) {
    return { ok: false, code: "FOREIGN_COLLISION", reason: `Refusing foreign-owned target without marker: ${destDir}` };
  }
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  } catch {
    return { ok: false, code: "CORRUPT_MARKER", reason: `Corrupt ownership marker at ${markerPath}` };
  }
  if (marker.adapterId !== expectedAdapterId || marker.prefix !== expectedPrefix) {
    return {
      ok: false,
      code: "FOREIGN_COLLISION",
      reason: `Target owned by ${marker.adapterId} (prefix=${marker.prefix}), not ${expectedAdapterId} (prefix=${expectedPrefix})`,
    };
  }
  const actualHashes = hashTreeFiles(destDir);
  const expectedHashes = marker.files ?? {};
  const allKeys = new Set([...Object.keys(actualHashes), ...Object.keys(expectedHashes)]);
  for (const k of allKeys) {
    if (actualHashes[k] !== expectedHashes[k]) {
      return {
        ok: false,
        code: "USER_EDITED_TARGET",
        reason: `Target file modified by user or drifted (${k}) in ${destDir}`,
      };
    }
  }
  return { ok: true, state: "owned_clean", marker };
}

function isSymlink(p) {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

export function writeOwnershipMarker(destDir, { adapterId, prefix, canonicalName, distributionMode, bundleRevision }) {
  const files = hashTreeFiles(destDir);
  const marker = {
    schemaVersion: 1,
    adapterId,
    prefix,
    canonicalName,
    distributionMode,
    bundleRevision,
    files,
  };
  fs.writeFileSync(path.join(destDir, OWNER_MARKER_FILE), JSON.stringify(marker, null, 2) + "\n", "utf8");
  return marker;
}
