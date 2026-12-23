import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { addRef, removeRef, withFileLock, writeFileAtomic } from "./refs.mjs";

export function resolveStateRoot(env = process.env) {
  if (env.RENACIMIENTO_STATE_HOME) return path.resolve(env.RENACIMIENTO_STATE_HOME);
  if (process.platform === "win32" && env.LOCALAPPDATA) {
    return path.join(env.LOCALAPPDATA, "renacimiento");
  }
  const xdg = env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  return path.join(xdg, "renacimiento");
}

export function resolveDataRoot(env = process.env) {
  if (env.RENACIMIENTO_DATA_HOME) return path.resolve(env.RENACIMIENTO_DATA_HOME);
  if (process.platform === "win32" && env.LOCALAPPDATA) {
    return path.join(env.LOCALAPPDATA, "renacimiento", "data");
  }
  const xdg = env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(xdg, "renacimiento");
}

export function resolveConfigRoot(env = process.env) {
  if (env.RENACIMIENTO_CONFIG_HOME) return path.resolve(env.RENACIMIENTO_CONFIG_HOME);
  const xdg = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdg, "renacimiento");
}

function isInsideDir(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function projectStorageKey(projectRoot) {
  return crypto.createHash("sha256").update(path.resolve(projectRoot)).digest("hex").slice(0, 16);
}

const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function assertSafeId(id, label = "runId") {
  if (typeof id !== "string" || !SAFE_ID_RE.test(id) || id.includes("..")) {
    const err = new Error(`Invalid ${label} "${id}": must match ${SAFE_ID_RE}`);
    err.code = "INVALID_NAME_COMPONENT";
    throw err;
  }
}

export class RunLedgerStore {
  constructor({ stateRoot = resolveStateRoot(), dataRoot = resolveDataRoot(), projectRoot, runId }) {
    assertSafeId(runId, "runId");
    if (projectRoot && isInsideDir(projectRoot, stateRoot)) {
      const err = new Error(`Refused stateRoot inside project worktree: ${stateRoot}`);
      err.code = "DURABLE_STORE_UNAVAILABLE";
      throw err;
    }
    this.stateRoot = path.resolve(stateRoot);
    this.dataRoot = path.resolve(dataRoot);
    this.projectKey = projectStorageKey(projectRoot || process.cwd());
    this.runId = runId;
    this.runDir = path.join(this.stateRoot, "runs", this.projectKey, runId);
    if (!isInsideDir(this.stateRoot, this.runDir)) {
      const err = new Error(`runDir escapes stateRoot: ${this.runDir}`);
      err.code = "INVALID_NAME_COMPONENT";
      throw err;
    }
    this.ledgerPath = path.join(this.runDir, "ledger.json");
    this.lockPath = path.join(this.runDir, ".run.lock");
  }

  saveAtomic(ledger) {
    return withFileLock(
      this.lockPath,
      () => {
        fs.mkdirSync(this.runDir, { recursive: true });
        if (ledger.pinnedDomain?.bundleRevision) {
          addRef(this.dataRoot, ledger.pinnedDomain.bundleRevision, {
            refId: `run-${this.runId}`,
            kind: "run",
            runId: this.runId,
          });
        }
        writeFileAtomic(this.ledgerPath, JSON.stringify(ledger, null, 2) + "\n", { mode: 0o600 });
        if (ledger.phaseStatus === "settled" && ledger.pinnedDomain?.bundleRevision) {
          removeRef(this.dataRoot, ledger.pinnedDomain.bundleRevision, `run-${this.runId}`);
        }
        return ledger;
      },
      { code: "RUN_LOCKED" }
    );
  }

  load() {
    if (!fs.existsSync(this.ledgerPath)) return null;
    return JSON.parse(fs.readFileSync(this.ledgerPath, "utf8"));
  }
}
