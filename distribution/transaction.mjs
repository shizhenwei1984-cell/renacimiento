import fs from "node:fs";
import path from "node:path";

import { withFileLock, writeFileAtomic } from "../runtime/refs.mjs";
import { inspectTargetSafety } from "./safety.mjs";

function journalFilePath(dataRoot, txKey) {
  return path.join(dataRoot, "state", `tx-${txKey}.journal.json`);
}

function activeMapPath(dataRoot) {
  return path.join(dataRoot, "state", "active-map.json");
}

export function listIncompleteJournals(dataRoot, targetDir = null) {
  const stateDir = path.join(dataRoot, "state");
  if (!fs.existsSync(stateDir)) return [];
  const out = [];
  for (const f of fs.readdirSync(stateDir).filter((n) => n.startsWith("tx-") && n.endsWith(".journal.json"))) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(stateDir, f), "utf8"));
      if (j.state !== "committed") {
        if (!targetDir || path.resolve(j.targetDir) === path.resolve(targetDir)) {
          out.push(j);
        }
      }
    } catch {
      out.push({ file: f, corrupt: true });
    }
  }
  return out;
}

/**
 * Safely recovers an interrupted swap journal WITHOUT deleting any user-edited entry (C03).
 */
export function recoverJournalIfPresent(journalPath) {
  if (!fs.existsSync(journalPath)) return null;
  let j;
  try {
    j = JSON.parse(fs.readFileSync(journalPath, "utf8"));
  } catch {
    return { recovered: false, code: "INSTALL_RECOVERY_REQUIRED", reason: `Corrupt journal ${journalPath}` };
  }
  if (j.state === "committed") {
    fs.unlinkSync(journalPath);
    return { recovered: true };
  }

  // Verify EVERY committed dir is unmodified before deleting it during rollback (C03)
  for (const destDir of j.committed ?? []) {
    if (!fs.existsSync(destDir)) continue;
    const check = inspectTargetSafety(destDir, j.adapterId ?? null, j.prefix ?? "", {
      expectedInstallMode: j.installMode ?? null,
      expectedProfile: j.profile ?? null,
    });
    if (!check.ok) {
      return {
        recovered: false,
        code: "USER_EDITED_TARGET",
        reason: `Refusing recovery rollback because committed entry was edited (${destDir}): ${check.reason}`,
      };
    }
  }

  for (const destDir of j.committed ?? []) {
    if (fs.existsSync(destDir)) fs.rmSync(destDir, { recursive: true, force: true });
  }
  // Restore backups (including pre-recorded backupPlan entries in case SIGKILL hit mid-rename)
  const seenBackups = new Set();
  for (const b of [...(j.backups ?? []), ...(j.backupPlan ?? [])]) {
    if (seenBackups.has(b.destDir)) continue;
    if (fs.existsSync(b.backupDir) && !fs.existsSync(b.destDir)) {
      fs.renameSync(b.backupDir, b.destDir);
      seenBackups.add(b.destDir);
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
 * Executes a crash-safe, locked, journaled directory swap transaction scoped to (targetDir, installMode, adapterId, prefix, profile).
 */
export function runSwapTransaction({
  dataRoot,
  targetDir,
  txKey,
  ownerMeta = {},
  items,
  stageRoot,
  onCommitted,
  faultAtSwapIndex = null,
}) {
  const lockPath = path.join(dataRoot, "state", `.tx-${txKey}.lock`);
  const jPath = journalFilePath(dataRoot, txKey);

  try {
    return withFileLock(
      lockPath,
      () => {
        const rec = recoverJournalIfPresent(jPath);
        if (rec && !rec.recovered) {
          if (fs.existsSync(stageRoot)) fs.rmSync(stageRoot, { recursive: true, force: true });
          return {
            status: rec.code === "USER_EDITED_TARGET" ? "REFUSED" : "RECOVERY_REQUIRED",
            code: rec.code,
            cliExit: rec.code === "USER_EDITED_TARGET" ? 4 : 6,
            reason: rec.reason,
          };
        }

        const backupPlan = items
          .filter((item) => fs.existsSync(item.destDir))
          .map((item) => ({
            destDir: item.destDir,
            backupDir: path.join(stageRoot, `__backup__${item.installedName}`),
          }));

        const journal = {
          schemaVersion: 2,
          txKey,
          targetDir,
          stageRoot,
          installMode: ownerMeta.installMode ?? null,
          adapterId: ownerMeta.adapterId ?? null,
          prefix: ownerMeta.prefix ?? "",
          profile: ownerMeta.profile ?? null,
          state: "swapping",
          backupPlan,
          backups: [],
          committed: [],
        };
        // Persist backupPlan BEFORE any rename so SIGKILL between backup rename and journal write still recovers cleanly!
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
  } catch (err) {
    // Clean up leaked stageRoot on lock refusal (C24)
    if (stageRoot && fs.existsSync(stageRoot)) {
      fs.rmSync(stageRoot, { recursive: true, force: true });
    }
    if (err.code === "INSTALL_LOCKED") {
      return { status: "REFUSED", code: "INSTALL_LOCKED", cliExit: 4, reason: err.message };
    }
    return { status: "FAILED_ROLLED_BACK", code: err.code ?? "INSTALL_ERROR", cliExit: 5, reason: err.message };
  }
}
