import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { resolveStateRoot } from "./ledger-store.mjs";
import { withFileLock, writeFileAtomic } from "./refs.mjs";

const MAX_RESULT_PAYLOAD_BYTES = 10 * 1024 * 1024;

/**
 * Tagged effectKey supporting both dispatch runs (`scopeKind: "run"`) and
 * standalone setup/doctor ops (`scopeKind: "op"`).
 */
export function computeEffectKey({
  scopeKind = "run",
  scopeId,
  phaseId = "",
  effectKind,
  seats = [],
  attemptId = 0,
  window = 0,
  requestId = "",
  ordinal = 0,
}) {
  if ((scopeKind !== "run" && scopeKind !== "op") || !scopeId || !effectKind) {
    throw new Error("computeEffectKey requires scopeKind (run|op), scopeId, and effectKind");
  }
  const tuple = JSON.stringify({
    scopeKind,
    scopeId,
    phaseId: phaseId ?? "",
    effectKind,
    seats: Array.isArray(seats) ? [...seats] : [],
    attemptId: attemptId ?? 0,
    window: window ?? 0,
    requestId: requestId ?? "",
    ordinal: ordinal ?? 0,
  });
  return `rn2-${crypto.createHash("sha256").update(tuple).digest("hex").slice(0, 24)}`;
}

export function digestRequest(payload) {
  return `sha256:${crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex")}`;
}

/**
 * Universal journaled host-operation store for dispatch, setup, and doctor --host.
 * Persists intent BEFORE the first external call and enforces single-consumer exit-10 relay results.
 */
const SAFE_SCOPE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export class HostOperationJournal {
  constructor({ stateRoot = resolveStateRoot(), scopeKind = "op", scopeId }) {
    if (typeof scopeId !== "string" || !SAFE_SCOPE_ID_RE.test(scopeId) || scopeId.includes("..")) {
      const err = new Error(`Invalid scopeId "${scopeId}"`);
      err.code = "INVALID_NAME_COMPONENT";
      throw err;
    }
    this.stateRoot = path.resolve(stateRoot);
    this.scopeKind = scopeKind;
    this.scopeId = scopeId;
    const sub = scopeKind === "run" ? "run-journals" : "ops";
    this.dir = path.join(this.stateRoot, sub, scopeId);
    const rel = path.relative(this.stateRoot, this.dir);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      const err = new Error(`Journal dir escapes stateRoot: ${this.dir}`);
      err.code = "INVALID_NAME_COMPONENT";
      throw err;
    }
    this.journalPath = path.join(this.dir, "journal.json");
    this.lockPath = path.join(this.dir, ".journal.lock");
  }

  init({ adapterId, route, command, pinnedDomain = null }) {
    return withFileLock(
      this.lockPath,
      () => {
        if (fs.existsSync(this.journalPath)) {
          return JSON.parse(fs.readFileSync(this.journalPath, "utf8"));
        }
        const doc = {
          schemaVersion: 2,
          scopeKind: this.scopeKind,
          scopeId: this.scopeId,
          adapterId,
          route,
          command,
          pinnedDomain,
          probeGeneration: 1,
          stepCounter: 0,
          pendingStep: null,
          entries: {},
        };
        writeFileAtomic(this.journalPath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
        return doc;
      },
      { code: "RUN_LOCKED" }
    );
  }

  load() {
    if (!fs.existsSync(this.journalPath)) return null;
    return JSON.parse(fs.readFileSync(this.journalPath, "utf8"));
  }

  /**
   * Increments probeGeneration strictly for "read" calls on a new resume turn.
   */
  advanceReadProbeGeneration() {
    return withFileLock(
      this.lockPath,
      () => {
        const doc = this.load();
        if (!doc) throw new Error(`Journal missing for ${this.scopeId}`);
        doc.probeGeneration += 1;
        writeFileAtomic(this.journalPath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
        return doc.probeGeneration;
      },
      { code: "RUN_LOCKED" }
    );
  }

  recordIssued({ callId, effectKey, safety, requestPayload }) {
    const requestSha256 = digestRequest(requestPayload);
    return withFileLock(
      this.lockPath,
      () => {
        const doc = this.load();
        if (!doc) throw new Error(`Journal missing for ${this.scopeId}`);
        const existing = doc.entries[callId];
        if (existing) {
          if (existing.requestSha256 !== requestSha256) {
            const err = new Error(`Journal diverged for callId=${callId}`);
            err.code = "JOURNAL_DIVERGED";
            throw err;
          }
          if (safety === "read" && existing.probeGeneration !== doc.probeGeneration) {
            existing.probeGeneration = doc.probeGeneration;
            existing.state = "issued";
            existing.result = null;
            writeFileAtomic(this.journalPath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
          }
          return existing;
        }
        const entry = {
          callId,
          effectKey,
          safety,
          probeGeneration: safety === "read" ? doc.probeGeneration : null,
          requestSha256,
          state: "issued",
          earlyId: null,
          result: null,
          error: null,
        };
        doc.entries[callId] = entry;
        writeFileAtomic(this.journalPath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
        return entry;
      },
      { code: "RUN_LOCKED" }
    );
  }

  recordEarlyReceipt(callId, earlyId) {
    return withFileLock(
      this.lockPath,
      () => {
        const doc = this.load();
        if (!doc || !doc.entries[callId]) return;
        doc.entries[callId].earlyId = earlyId;
        writeFileAtomic(this.journalPath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
      },
      { code: "RUN_LOCKED" }
    );
  }

  recordReturned(callId, result) {
    return withFileLock(
      this.lockPath,
      () => {
        const doc = this.load();
        if (!doc || !doc.entries[callId]) throw new Error(`Unknown callId=${callId}`);
        doc.entries[callId].state = "returned";
        doc.entries[callId].result = result;
        if (doc.entries[callId].safety === "read") {
          doc.entries[callId].probeGeneration = doc.probeGeneration;
        }
        writeFileAtomic(this.journalPath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
        return doc.entries[callId];
      },
      { code: "RUN_LOCKED" }
    );
  }

  /**
   * Prepares an exit-10 MCP relay batch and persists the single-consumer outstanding step.
   */
  openRelayStep(calls) {
    return withFileLock(
      this.lockPath,
      () => {
        const doc = this.load();
        if (!doc) throw new Error(`Journal missing for ${this.scopeId}`);
        doc.stepCounter += 1;
        const stepId = `step-${doc.stepCounter}`;
        const requestDigest = digestRequest({ opId: this.scopeId, stepId, calls });
        for (const c of calls) {
          if (!doc.entries[c.callId]) {
            doc.entries[c.callId] = {
              callId: c.callId,
              effectKey: c.effectKey ?? c.callId,
              safety: c.safety ?? "read",
              probeGeneration: (c.safety ?? "read") === "read" ? doc.probeGeneration : null,
              requestSha256: digestRequest(c),
              state: "issued",
              earlyId: null,
              result: null,
              error: null,
            };
          }
        }
        doc.pendingStep = {
          stepId,
          requestDigest,
          outstandingCallIds: calls.map((c) => c.callId),
          consumed: false,
        };
        writeFileAtomic(this.journalPath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
        return {
          status: "HOST_CALL_PENDING",
          code: "HOST_CALL_PENDING",
          cliExit: 10,
          opId: this.scopeId,
          stepId,
          requestDigest,
          calls,
        };
      },
      { code: "RUN_LOCKED" }
    );
  }

  /**
   * Single-consumer atomic ingestion of `--op <opId> --results -` relay responses.
   */
  ingestRelayResults(rawPayload) {
    const serialized = typeof rawPayload === "string" ? rawPayload : JSON.stringify(rawPayload);
    if (Buffer.byteLength(serialized, "utf8") > MAX_RESULT_PAYLOAD_BYTES) {
      return { ok: false, code: "HOST_RESPONSE_INVALID", cliExit: 3, reason: "Relay payload exceeds maximum size" };
    }
    let payload;
    try {
      payload = typeof rawPayload === "string" ? JSON.parse(rawPayload) : rawPayload;
    } catch (err) {
      return { ok: false, code: "HOST_RESPONSE_INVALID", cliExit: 3, reason: `Invalid JSON: ${err.message}` };
    }

    return withFileLock(
      this.lockPath,
      () => {
        const doc = this.load();
        if (!doc || !doc.pendingStep || doc.pendingStep.consumed) {
          return { ok: false, code: "JOURNAL_DIVERGED", cliExit: 3, reason: "No unconsumed pending relay step" };
        }
        if (payload.opId !== this.scopeId || payload.stepId !== doc.pendingStep.stepId) {
          return {
            ok: false,
            code: "JOURNAL_DIVERGED",
            cliExit: 3,
            reason: `Relay step mismatch: expected (${this.scopeId}, ${doc.pendingStep.stepId})`,
          };
        }
        if (payload.requestDigest !== doc.pendingStep.requestDigest) {
          return {
            ok: false,
            code: "JOURNAL_DIVERGED",
            cliExit: 3,
            reason: "Relay requestDigest mismatch (possible tampered or stale continuation)",
          };
        }
        const results = payload.results;
        if (!results || typeof results !== "object") {
          return { ok: false, code: "HOST_RESPONSE_INVALID", cliExit: 3, reason: "Missing results map" };
        }
        for (const callId of Object.keys(results)) {
          if (!doc.pendingStep.outstandingCallIds.includes(callId)) {
            return { ok: false, code: "HOST_RESPONSE_INVALID", cliExit: 3, reason: `Unexpected callId "${callId}"` };
          }
          if (doc.entries[callId]) {
            doc.entries[callId].state = "returned";
            doc.entries[callId].result = results[callId];
            if (doc.entries[callId].safety === "read") {
              doc.entries[callId].probeGeneration = doc.probeGeneration;
            }
          }
        }
        doc.pendingStep.consumed = true;
        writeFileAtomic(this.journalPath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
        return { ok: true, code: null, cliExit: 0, consumedCount: Object.keys(results).length, consumedCallIds: Object.keys(results) };
      },
      { code: "RUN_LOCKED" }
    );
  }
}
