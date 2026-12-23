import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { digestRequest } from "./host-op.mjs";

const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const BASE_ENV_KEYS = ["PATH", "HOME", "USER", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "SystemRoot", "COMSPEC"];

export class HostCallPendingError extends Error {
  constructor(relayEnvelope) {
    super("HOST_CALL_PENDING");
    this.code = "HOST_CALL_PENDING";
    this.relay = relayEnvelope;
  }
}

export class UncertainLaunchError extends Error {
  constructor(callId, entry) {
    super(`Uncertain unkeyed effect for callId=${callId}`);
    this.code = "UNCERTAIN_LAUNCH";
    this.callId = callId;
    this.entry = entry;
  }
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isInsideDir(parent, child) {
  const realParent = safeRealpath(parent);
  const realChild = safeRealpath(child);
  const rel = path.relative(realParent, realChild);
  const escapes = rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  return rel === "" || !escapes;
}

export function buildAllowedProcessEnv(sourceEnv = process.env, hostProcessEnv = []) {
  const out = {};
  for (const key of [...BASE_ENV_KEYS, ...hostProcessEnv]) {
    if (typeof sourceEnv[key] === "string") {
      out[key] = sourceEnv[key];
    }
  }
  return out;
}

export function resolveSafeHostExecutable(file, projectRoot, sourceEnv = process.env, cwd = process.cwd()) {
  if (typeof file !== "string" || !file.trim()) {
    const err = new Error("Empty host executable");
    err.code = "HOST_NOT_FOUND";
    throw err;
  }
  let resolved = null;
  if (path.isAbsolute(file)) {
    resolved = path.resolve(file);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      const err = new Error(`Host executable not found: ${resolved}`);
      err.code = "HOST_NOT_FOUND";
      throw err;
    }
  } else if (file.includes("/") || file.includes("\\")) {
    resolved = path.resolve(cwd, file);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
      const err = new Error(`Host executable not found: ${resolved}`);
      err.code = "HOST_NOT_FOUND";
      throw err;
    }
  } else {
    // Do NOT strip empty PATH entries: POSIX treats an empty entry as cwd (R2-01 / Opus F1).
    const rawPath = typeof sourceEnv.PATH === "string" ? sourceEnv.PATH : "";
    const pathDirs = rawPath === "" ? [] : rawPath.split(path.delimiter);
    for (const d of pathDirs) {
      const absDir = d === "" ? path.resolve(cwd) : path.isAbsolute(d) ? d : path.resolve(cwd, d);
      const cand = path.join(absDir, file);
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        resolved = cand;
        break;
      }
    }
    if (!resolved) {
      const err = new Error(`Host executable not found: ${file}`);
      err.code = "HOST_NOT_FOUND";
      throw err;
    }
  }
  if (process.platform === "win32" && /\.cmd$/i.test(resolved)) {
    const err = new Error(`Unsupported .cmd shim executable: ${resolved}`);
    err.code = "HOST_CLI_SHIM_UNSUPPORTED";
    throw err;
  }
  if (projectRoot && isInsideDir(projectRoot, resolved)) {
    const err = new Error(`Refused host executable inside project root: ${resolved}`);
    err.code = "HOST_EXECUTABLE_UNTRUSTED";
    throw err;
  }
  return resolved;
}

/**
 * Journaled HostPort enforcing:
 * - intent persisted before I/O, returned persisted before handing back to driver
 * - read/keyed/unkeyed replay safety (unkeyed issued or timed-out -> UNCERTAIN_LAUNCH)
 * - shell: false, explicit env allowlist, realpath project-root binary refusal, earlyReceipt capture
 */
export function createJournaledHostPort({
  journal,
  projectRoot = null,
  hostProcessEnv = [],
  sourceEnv = process.env,
  inProcessMcp = null,
}) {
  return {
    mcp: {
      async listTools({ callId, server, effectKey = callId }) {
        const doc = journal.load();
        const existing = doc?.entries?.[callId];
        if (existing?.state === "returned" && existing.probeGeneration === doc.probeGeneration) {
          return existing.result;
        }
        const req = { kind: "mcp.listTools", callId, server, safety: "read", effectKey };
        journal.recordIssued({ callId, effectKey, safety: "read", requestPayload: req });
        if (inProcessMcp) {
          const res = await inProcessMcp.listTools({ callId, server });
          journal.recordReturned(callId, res);
          return res;
        }
        throw new HostCallPendingError(journal.openRelayStep([req]));
      },

      async call({ callId, server, tool, args = {}, safety = "unkeyed", effectKey = callId }) {
        const req = { kind: "mcp.call", callId, server, tool, args, safety, effectKey };
        const reqSha = digestRequest(req);
        const doc = journal.load();
        const existing = doc?.entries?.[callId];
        if (existing) {
          if (existing.requestSha256 && existing.requestSha256 !== reqSha) {
            const err = new Error(`Journal diverged for callId=${callId}`);
            err.code = "JOURNAL_DIVERGED";
            throw err;
          }
          if (existing.state === "returned") {
            if (safety !== "read" || existing.probeGeneration === doc.probeGeneration) {
              return existing.result;
            }
          } else if (existing.state === "issued" && safety === "unkeyed") {
            throw new UncertainLaunchError(callId, existing);
          }
        }
        journal.recordIssued({ callId, effectKey, safety, requestPayload: req });
        if (inProcessMcp) {
          const res = await inProcessMcp.call({ callId, server, tool, args, safety });
          journal.recordReturned(callId, res);
          return res;
        }
        throw new HostCallPendingError(journal.openRelayStep([req]));
      },
    },

    process: {
      async run({
        callId,
        file,
        args = [],
        cwd = process.cwd(),
        stdin = undefined,
        timeoutMs = 30000,
        safety = "unkeyed",
        earlyReceipt = null,
        effectKey = callId,
      }) {
        const doc = journal.load();
        const existing = doc?.entries?.[callId];
        if (existing) {
          if (existing.state === "returned") {
            if (safety !== "read" || existing.probeGeneration === doc.probeGeneration) {
              return existing.result;
            }
          } else if (existing.state === "issued" && safety === "unkeyed") {
            throw new UncertainLaunchError(callId, existing);
          }
        }

        const safeFile = resolveSafeHostExecutable(file, projectRoot, sourceEnv, cwd);
        const req = { kind: "process.run", callId, file: safeFile, args, cwd, safety, effectKey };
        journal.recordIssued({ callId, effectKey, safety, requestPayload: req });

        const childEnv = buildAllowedProcessEnv(sourceEnv, hostProcessEnv);
        const result = await new Promise((resolve, reject) => {
          const child = spawn(safeFile, args, {
            cwd,
            env: childEnv,
            shell: false,
            stdio: ["pipe", "pipe", "pipe"],
          });

          let stdout = "";
          let stderr = "";
          let earlyCaptured = false;
          let timedOut = false;
          const timer = setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, timeoutMs);

          child.stdout.on("data", (chunk) => {
            if (stdout.length < MAX_CAPTURE_BYTES) stdout += chunk.toString("utf8");
          });
          child.stderr.on("data", (chunk) => {
            const text = chunk.toString("utf8");
            if (stderr.length < MAX_CAPTURE_BYTES) stderr += text;
            if (!earlyCaptured && earlyReceipt instanceof RegExp) {
              const m = stderr.match(earlyReceipt);
              if (m) {
                earlyCaptured = true;
                journal.recordEarlyReceipt(callId, m[1] ?? m[0]);
              }
            }
          });
          child.on("error", (err) => {
            clearTimeout(timer);
            if (err.code === "ENOENT") {
              const mapped = new Error(`Host executable not found: ${safeFile}`);
              mapped.code = "HOST_NOT_FOUND";
              reject(mapped);
            } else {
              reject(err);
            }
          });
          child.on("close", (code) => {
            clearTimeout(timer);
            if (timedOut) {
              // Timed-out launch remains "issued" and enters uncertain-launch reconciliation (C23)
              const curEntry = journal.load()?.entries?.[callId] ?? null;
              reject(new UncertainLaunchError(callId, curEntry));
              return;
            }
            resolve({ exitCode: code ?? 1, stdout, stderr });
          });

          if (stdin !== undefined) {
            child.stdin.write(stdin);
          }
          child.stdin.end();
        });

        journal.recordReturned(callId, result);
        return result;
      },
    },
  };
}
