import fs from "node:fs";
import path from "node:path";

import { withFileLock, writeFileAtomic } from "../runtime/refs.mjs";

function journalFilePath(dataRoot, txKey) {
  return path.join(dataRoot, "state", `tx-${txKey}.journal.json`);
}

function activeMapPath(dataRoot) {
  return path.join(dataRoot, "state", "active-map.json");
}

function recoverJournalIfPresent(journalPath) {
  if (!fs.existsSync(journalPath)) return null;
  let j;
  try {
    j = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  } catch {
    return { recovered: false, code: "INSTALL_RECOVERY_REQUIRED" };
  }
  if (j.state === "committed") {
    fs.unlinkSync(journalPath);
    return { recovered: true };
  }
  // Roll back any swapped entries and restore backups cleanly
  for (const destDir of j.committed ?? []) {
    if (fs.existsSync(destDir)) fs.rmSync(destDir, { recursive: true, force: true });
  }
  for (const b of j.backups ?? []) {
    if (fs.existsSync(b.backupDir)) {
      fs.renameSync(b.backupDir, b.destDir);
    }
  }
  if (j.stageRoot && fs.existsSync(j.stageRoot)) {
    fs.rmSync(j.stageRoot, { recursive: true, force: true });
  }
  fs.unlinkSync(journalPath);
  return { recovered: true };
}

export function readActiveMap(dataRoot) {
  const file = activeMapPath(dataRoot);
  if (!fs.existsSync(file)) return { schemaVersion: 2, entries: {} };
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return { schemaVersion: 2, entries: {} };
  }
}

export function updateActiveMap(dataRoot, updater) {
  const cur = readActiveMap(dataRoot);
  const next = updater(structuredClone(cur));
  writeFileAtomic(activeMapPath(dataRoot), JSON.stringify(next, null, 2) + "\n", { mode: 0o644 });
  return next;
}

/**
 * Executes a crash-safe, locked, journaled directory swap transaction on one filesystem.
 * Recovers cleanly if killed mid-swap (`faultAtSwapIndex` enables deterministic crash tests).
 */
export function runSwapTransaction({
  dataRoot,
  targetDir,
  txKey,
  items, // [{ installedName, stagedDir, destDir }]
  stageRoot,
  onCommitted,
  faultAtSwapIndex = null,
}) {
  const lockPath = path.join(dataRoot, "state", `.tx-${txKey}.lock`);
  const jPath = journalFilePath(dataRoot, txKey);

  return withFileLock(
    lockPath,
    () => {
      const rec = recoverJournalIfPresent(jPath);
      if (rec && !rec.recovered) {
        return { status: "RECOVERY_REQUIRED", code: "INSTALL_RECOVERY_REQUIRED", cliExit: 6 };
      }

      const journal = {
        schemaVersion: 2,
        txKey,
        targetDir,
        stageRoot,
        state: "swapping",
        backups: [],
        committed: [],
      };
      writeFileAtomic(jPath, JSON.stringify(journal, null, 2) + "\n");

      try {
        for (let i = 0; i < items.length; i += 1) {
          if (faultAtSwapIndex !== null && i === faultAtSwapIndex) {
            throw new Error(`Simulated crash at swap index ${i}`);
          }
          const item = items[i];
          if (fs.existsSync(item.destDir)) {
            const backupDir = path.join(stageRoot, `__backup__${item.installedName}`);
            fs.renameSync(item.destDir, backupDir);
            journal.backups.push({ destDir: item.destDir, backupDir });
            writeFileAtomic(jPath, JSON.stringify(journal, null, 2) + "\n");
          }
          fs.renameSync(item.stagedDir, item.destDir);
          journal.committed.push(item.destDir);
          writeFileAtomic(jPath, JSON.stringify(journal, null, 2) + "\n");
        }

        if (typeof onCommitted === "function") {
          onCommitted();
        }

        journal.state = "committed";
        writeFileAtomic(jPath, JSON.stringify(journal, null, 2) + "\n");
        if (fs.existsSync(stageRoot)) fs.rmSync(stageRoot, { recursive: true, force: true });
        fs.unlinkSync(jPath);
        return { status: "COMMITTED" };
      } catch (err) {
        recoverJournalIfPresent(jPath);
        return {
          status: "FAILED_ROLLED_BACK",
          code: "INSTALL_ERROR",
          cliExit: 5,
          reason: err.message,
        };
      }
    },
    { code: "INSTALL_LOCKED" }
  );
}
