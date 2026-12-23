import fs from "node:fs";
import path from "node:path";

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

export function writeFileAtomic(filePath, content, { mode = undefined } = {}) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  const fd = fs.openSync(tmp, "w", mode);
  try {
    fs.writeSync(fd, content, null, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
}

/**
 * Exclusive file lock with stale dead-PID recovery.
 */
export function withFileLock(lockPath, fn, { code = "INSTALL_LOCKED" } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let acquired = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() }) + "\n");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      try {
        const info = JSON.parse(fs.readFileSync(lockPath, "utf8"));
        if (!isPidAlive(info.pid)) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Unreadable lock file treated as held
      }
      const lockErr = new Error(`Lock already held: ${lockPath}`);
      lockErr.code = code;
      throw lockErr;
    }
  }
  if (!acquired) {
    const lockErr = new Error(`Could not acquire lock: ${lockPath}`);
    lockErr.code = code;
    throw lockErr;
  }
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

function refsRoot(dataRoot) {
  return path.join(dataRoot, "refs");
}

function revDir(dataRoot, rev) {
  return path.join(refsRoot(dataRoot), rev);
}

function storeLockPath(dataRoot) {
  return path.join(dataRoot, ".store.lock");
}

export function addRef(dataRoot, rev, refRecord) {
  if (!refRecord?.refId || !["install", "attachment", "run"].includes(refRecord.kind)) {
    throw new Error("Ref record requires refId and kind (install|attachment|run)");
  }
  return withFileLock(storeLockPath(dataRoot), () => {
    const dir = revDir(dataRoot, rev);
    fs.mkdirSync(dir, { recursive: true });
    const record = {
      ...refRecord,
      rev,
      targetPath: refRecord.targetPath ? path.resolve(refRecord.targetPath) : null,
      createdAt: refRecord.createdAt ?? new Date().toISOString(),
    };
    const file = path.join(dir, `${refRecord.refId}.json`);
    writeFileAtomic(file, JSON.stringify(record, null, 2) + "\n");
    return record;
  });
}

export function removeRef(dataRoot, rev, refId) {
  return withFileLock(storeLockPath(dataRoot), () => {
    const file = path.join(revDir(dataRoot, rev), `${refId}.json`);
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      return true;
    }
    return false;
  });
}

export function listRefs(dataRoot, rev = null) {
  const root = refsRoot(dataRoot);
  if (!fs.existsSync(root)) return [];
  const revs = rev ? [rev] : fs.readdirSync(root).sort();
  const out = [];
  for (const r of revs) {
    const dir = path.join(root, r);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
      try {
        out.push(JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")));
      } catch {
        // skip corrupt ref entry (reported by doctor)
      }
    }
  }
  return out;
}

export function countRefs(dataRoot, rev) {
  return listRefs(dataRoot, rev).length;
}

/**
 * Returns ONLY validated, registry-owned installation paths from <dataRoot>/refs/.
 * Used by runtime/source.mjs so arbitrary unregistered .renacimiento-owner.json files never exclude source files.
 */
export function listRegisteredInstallPaths(dataRoot) {
  const all = listRefs(dataRoot);
  const paths = new Set();
  for (const ref of all) {
    if (ref.kind !== "install") continue;
    // Prefer individual owned entry paths so user's own sibling skills in the same skills root are NEVER excluded (C12)
    if (Array.isArray(ref.entryPaths) && ref.entryPaths.length > 0) {
      for (const ep of ref.entryPaths) {
        if (typeof ep === "string" && ep) paths.add(path.resolve(ep));
      }
      if (typeof ref.bundleRoot === "string" && ref.bundleRoot) {
        paths.add(path.resolve(ref.bundleRoot));
      }
    } else if (typeof ref.targetPath === "string" && ref.targetPath) {
      // Legacy ref without entryPaths (R2-12): when targetPath exists as a shared skills root,
      // exclude ONLY owned subdirectories with .renacimiento-owner.json so user siblings are never dropped!
      const tPath = path.resolve(ref.targetPath);
      if (fs.existsSync(tPath) && fs.statSync(tPath).isDirectory() && !fs.existsSync(path.join(tPath, ".renacimiento-owner.json"))) {
        for (const ent of fs.readdirSync(tPath, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
          const child = path.join(tPath, ent.name);
          if (fs.existsSync(path.join(child, ".renacimiento-owner.json"))) {
            paths.add(path.resolve(child));
          }
        }
      } else {
        paths.add(tPath);
      }
      if (typeof ref.bundleRoot === "string" && ref.bundleRoot) {
        paths.add(path.resolve(ref.bundleRoot));
      }
    }
  }
  return [...paths].sort();
}
