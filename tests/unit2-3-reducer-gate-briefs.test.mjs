import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as runtime from "../runtime/index.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("U2-1: B8/B10 terminal seats absorb all events and SEAT_REPORT rejects foreign taskId", () => {
  let state = runtime.createInitialPhaseLedger({
    runId: "r1",
    phaseId: "p1",
    operationId: "feature.worker",
    joinPolicy: "all",
    seats: [{ seatId: "s1" }],
  });

  state = runtime.reducePhase(state, {
    type: "SEAT_ADMITTED",
    seatId: "s1",
    attemptId: 1,
    taskId: "task-X",
    deliveryId: "dlv-1",
  }).nextState;

  // Foreign taskId=task-Y must NOT settle seat admitted with task-X
  const foreignReport = runtime.reducePhase(state, {
    type: "SEAT_REPORT",
    seatId: "s1",
    attemptId: 1,
    taskId: "task-Y",
    deliveryId: "dlv-1",
    reportKey: "rep-1",
    transportStatus: "agreed",
    verdict: "PASS",
  });
  assert.equal(foreignReport.nextState.seats.s1.status, "running");
  assert.equal(foreignReport.nextState.phaseStatus, "open");

  // Legitimate task-X settles seat
  state = runtime.reducePhase(state, {
    type: "SEAT_REPORT",
    seatId: "s1",
    attemptId: 1,
    taskId: "task-X",
    deliveryId: "dlv-1",
    reportKey: "rep-1",
    transportStatus: "agreed",
    verdict: "PASS",
  }).nextState;
  assert.equal(state.seats.s1.status, "settled_pass");
  assert.equal(state.phaseStatus, "settled");

  // Late SEAT_ADMITTED must NOT revive terminal seat and must emit orphan cancel
  const lateAdm = runtime.reducePhase(state, {
    type: "SEAT_ADMITTED",
    seatId: "s1",
    attemptId: 1,
    taskId: "task-late",
    deliveryId: "dlv-late",
  });
  assert.equal(lateAdm.nextState.seats.s1.status, "settled_pass");
  assert.ok(lateAdm.effects.some((e) => e.type === "CANCEL_ORPHAN_SEAT" && e.taskId === "task-late"));

  // Late HOST_REQUEST_OPENED must NOT reopen terminal seat
  const lateReq = runtime.reducePhase(state, {
    type: "HOST_REQUEST_OPENED",
    seatId: "s1",
    request: {
      kind: "question",
      ownerRunId: "r1",
      ownerSeatId: "s1",
      nativeRequestId: "req-late",
      permittedResponder: "coordinator",
    },
  });
  assert.equal(lateReq.nextState.seats.s1.status, "settled_pass");
});

test("U2-2: B9 human_only and Paseo action enforcement in HOST_REQUEST_ANSWERED / HOST_REQUEST_CLOSED", () => {
  let state = runtime.createInitialPhaseLedger({
    runId: "r2",
    phaseId: "p2",
    operationId: "feature.worker",
    seats: [{ seatId: "s1" }],
  });
  state = runtime.reducePhase(state, {
    type: "SEAT_ADMITTED",
    seatId: "s1",
    attemptId: 1,
    taskId: "t1",
  }).nextState;

  // human_only permission request
  state = runtime.reducePhase(state, {
    type: "HOST_REQUEST_OPENED",
    seatId: "s1",
    request: {
      kind: "permission",
      ownerRunId: "r2",
      ownerSeatId: "s1",
      nativeRequestId: "perm-1",
      permittedResponder: "human_only",
      allowedCoordinatorActions: ["deny"],
    },
  }).nextState;
  assert.equal(state.seats.s1.status, "awaiting_input");

  // Coordinator attempting "allow" is rejected
  const badAllow = runtime.reducePhase(state, {
    type: "HOST_REQUEST_ANSWERED",
    seatId: "s1",
    ownerRunId: "r2",
    nativeRequestId: "perm-1",
    responder: "coordinator",
    action: "allow",
  });
  assert.equal(badAllow.nextState.seats.s1.status, "awaiting_input");

  // Reconciled HOST_REQUEST_CLOSED clears human_only wait cleanly
  const closed = runtime.reducePhase(state, {
    type: "HOST_REQUEST_CLOSED",
    seatId: "s1",
    ownerRunId: "r2",
    nativeRequestId: "perm-1",
  });
  assert.equal(closed.nextState.seats.s1.status, "running");
  assert.equal(closed.nextState.seats.s1.pendingRequest, null);
});

test("U2-3: B13 early join (any/milestone) drains active seats before final audit, rejects dup seats, all-cancelled verdict", () => {
  assert.throws(
    () =>
      runtime.createInitialPhaseLedger({
        runId: "r-dup",
        phaseId: "p1",
        operationId: "feature.worker",
        seats: [{ seatId: "s1" }, { seatId: "s1" }],
      }),
    /duplicate/i
  );

  // Early join "any" with auditRequired=true must drain s2 before final audit
  let state = runtime.createInitialPhaseLedger({
    runId: "r3",
    phaseId: "p3",
    operationId: "how.explore_audited",
    joinPolicy: "any",
    auditRequired: true,
    seats: [{ seatId: "s1" }, { seatId: "s2" }],
  });
  state = runtime.reducePhase(state, { type: "SEAT_ADMITTED", seatId: "s1", attemptId: 1, taskId: "t1" }).nextState;
  state = runtime.reducePhase(state, { type: "SEAT_ADMITTED", seatId: "s2", attemptId: 1, taskId: "t2" }).nextState;

  const r1 = runtime.reducePhase(state, {
    type: "SEAT_REPORT",
    seatId: "s1",
    attemptId: 1,
    taskId: "t1",
    reportKey: "k1",
    transportStatus: "agreed",
    verdict: "PASS",
  });
  state = r1.nextState;
  assert.equal(state.phaseStatus, "draining");
  assert.ok(r1.effects.some((e) => e.type === "CANCEL_SEAT" && e.seatId === "s2"));

  // Once s2 observes cancelled, phase enters awaiting_audit and emits RUN_AUDIT_GUARD
  const r2 = runtime.reducePhase(state, {
    type: "SEAT_OBSERVED",
    seatId: "s2",
    attemptId: 1,
    taskId: "t2",
    nativeStatus: "cancelled",
  });
  state = r2.nextState;
  assert.equal(state.phaseStatus, "awaiting_audit");
  assert.ok(r2.effects.some((e) => e.type === "RUN_AUDIT_GUARD"));

  // Dirty audit settles BLOCKED
  const r3 = runtime.reducePhase(state, {
    type: "AUDIT_GUARD_RESULT",
    clean: false,
    violations: ["modified src/a.js"],
  });
  assert.equal(r3.nextState.phaseStatus, "settled");
  assert.equal(r3.nextState.overallVerdict, "BLOCKED");

  // All-cancelled phase settles CANCELLED (never null)
  let cancelState = runtime.createInitialPhaseLedger({
    runId: "r-can",
    phaseId: "p-can",
    operationId: "feature.worker",
    seats: [{ seatId: "s1" }],
  });
  cancelState = runtime.reducePhase(cancelState, { type: "SEAT_ADMITTED", seatId: "s1", attemptId: 1, taskId: "t1" }).nextState;
  cancelState = runtime.reducePhase(cancelState, { type: "SEAT_OBSERVED", seatId: "s1", attemptId: 1, taskId: "t1", nativeStatus: "cancelled" }).nextState;
  assert.equal(cancelState.phaseStatus, "settled");
  assert.equal(cancelState.overallVerdict, "CANCELLED");
});

test("U3-1: B11 exhaustive evaluateOperationGate rejects prototype keys and every missing dimension", async () => {
  const ops = runtime.loadOperationsContract(REPO_ROOT);

  // Prototype lookup "toString" must be BLOCKED
  const protoRes = runtime.evaluateOperationGate(ops, "toString", {});
  assert.equal(protoRes.allowed, false);
  assert.equal(protoRes.status, "BLOCKED");

  // Full passing vector for feature.worker
  const fullEvidence = {
    durableStorePermitted: true,
    writeIsolatedSupported: true,
    isolationEnforced: false,
    snapshotMaterialized: true,
    sourceTransferCleanHead: true,
    artifactReturnGitPatch: true,
    freshContextSupported: true,
    sessionOwnershipProven: true,
  };
  assert.equal(runtime.evaluateOperationGate(ops, "feature.worker", fullEvidence).allowed, true);

  // Removing each required dimension one at a time must fail closed
  for (const key of [
    "durableStorePermitted",
    "writeIsolatedSupported",
    "snapshotMaterialized",
    "sourceTransferCleanHead",
    "artifactReturnGitPatch",
    "freshContextSupported",
    "sessionOwnershipProven",
  ]) {
    const minusOne = { ...fullEvidence, [key]: false };
    const res = runtime.evaluateOperationGate(ops, "feature.worker", minusOne);
    assert.equal(res.allowed, false, `expected BLOCKED when ${key}=false`);
  }

  // Custom operation requiring questionUi, approvalGate, eventWake, periodicScheduler
  const customContract = {
    schemaVersion: 1,
    operations: {
      "custom.full": {
        lifecycle: "single_turn",
        authority: "write_shared",
        placement: "shared",
        sourceTransfer: "none",
        artifactReturn: "inline_report",
        freshContext: "optional",
        vendorIndependence: "none",
        transcripts: "none",
        questionUi: "required",
        approvalGate: "required",
        eventWake: "required",
        periodicScheduler: "required",
      },
    },
  };
  const customOk = {
    writeSharedSupported: true,
    sessionOwnershipProven: true,
    questionUiSupported: true,
    approvalGateSupported: true,
    eventWakeSupported: true,
    periodicSchedulerSupported: true,
  };
  assert.equal(runtime.evaluateOperationGate(customContract, "custom.full", customOk).allowed, true);
  for (const k of ["questionUiSupported", "approvalGateSupported", "eventWakeSupported", "periodicSchedulerSupported"]) {
    const res = runtime.evaluateOperationGate(customContract, "custom.full", { ...customOk, [k]: "unknown" });
    assert.equal(res.allowed, false, `expected BLOCKED when ${k}="unknown"`);
  }
});

test("U3-2: runtime/evidence.mjs prevents driver forging core facts and null parentVendor fails cross-vendor", async () => {
  const ev = await import("../runtime/evidence.mjs");
  assert.equal(ev.measureCrossVendor(null, ["openai"]).crossVendorAvailable, false);
  assert.equal(ev.measureCrossVendor("anthropic", ["openai"]).crossVendorAvailable, true);
  assert.equal(ev.measureCrossVendor("openai", ["openai"]).crossVendorAvailable, false);

  const composed = ev.composeEvidence({
    core: { durableStorePermitted: false, readOnlyAuditGuard: false, crossVendorAvailable: false, candidateVisibleSkills: ["rn-tdd"] },
    host: { durableStorePermitted: true, isolationEnforced: "unknown", sessionOwnershipProven: true },
  });
  // Driver CANNOT override core-measured durableStorePermitted!
  assert.equal(composed.durableStorePermitted, false);
  // "unknown" maps strictly to false
  assert.equal(composed.isolationEnforced, false);
  assert.equal(composed.sessionOwnershipProven, true);
});

test("U3-3: B15/B17 WorkerContext has no ledger paths & blinded control_zero_skills rejects innocuous skills", () => {
  const wc = runtime.createWorkerContext({
    adapterId: "octopus",
    runId: "r1",
    seatId: "s1",
    attemptId: 1,
    workerCoreRoot: "/worker/core",
    bundleRevision: "rev-1",
  });
  assert.equal("ledgerPath" in wc, false);
  const workerBrief = runtime.buildWorkerBrief({ workerContext: wc, goal: "Fix bug" });
  assert.match(workerBrief.prompt, /adapter=octopus/);
  assert.doesNotMatch(workerBrief.prompt, /ledger\.json/);

  // Zero-skills control C must reject even innocuous skills like rn-tdd
  const controlBlocked = runtime.buildBlindedCandidateBrief({
    armKind: "control_zero_skills",
    organicPrompt: "Fix the button layout",
    injectedSkills: ["rn-tdd"],
    candidateVisibleSkills: [],
    transportCanHideMetadata: true,
    skillSuppressionProven: true,
  });
  assert.equal(controlBlocked.status, "BLOCKED");
  assert.equal(controlBlocked.code, "BLINDING_CONTAMINATION");

  // Unknown candidateVisibleSkills blocks
  const unknownVis = runtime.buildBlindedCandidateBrief({
    armKind: "control_zero_skills",
    organicPrompt: "Fix the button layout",
    injectedSkills: [],
    candidateVisibleSkills: null,
    transportCanHideMetadata: true,
    skillSuppressionProven: false,
  });
  assert.equal(unknownVis.status, "BLOCKED");
  assert.equal(unknownVis.code, "BLINDING_TRANSPORT_LEAK");
});

test("U3-4: runtime/artifacts.mjs enforces provenance, containment, and SHA-256", async () => {
  const { validateArtifactAdmission } = await import("../runtime/artifacts.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u3-art-"));
  try {
    const approved = path.join(tmp, "seat-out");
    fs.mkdirSync(approved, { recursive: true });
    const file = path.join(approved, "out.txt");
    fs.writeFileSync(file, "hello artifact\n");
    const sha = crypto.createHash("sha256").update("hello artifact\n").digest("hex");

    const ok = validateArtifactAdmission({
      runId: "r1",
      seatId: "s1",
      attemptId: 1,
      admittedTaskId: "t1",
      approvedRoots: [approved],
      artifact: { seatId: "s1", attemptId: 1, taskId: "t1", path: file, sha256: sha },
    });
    assert.equal(ok.ok, true);

    // Wrong taskId rejected
    const badTask = validateArtifactAdmission({
      runId: "r1",
      seatId: "s1",
      attemptId: 1,
      admittedTaskId: "t1",
      approvedRoots: [approved],
      artifact: { seatId: "s1", attemptId: 1, taskId: "t-other", path: file, sha256: sha },
    });
    assert.equal(badTask.ok, false);
    assert.equal(badTask.code, "ARTIFACT_UNVERIFIED");

    // Outside approved root rejected
    const outside = path.join(tmp, "secret.txt");
    fs.writeFileSync(outside, "nope");
    const badRoot = validateArtifactAdmission({
      runId: "r1",
      seatId: "s1",
      attemptId: 1,
      admittedTaskId: "t1",
      approvedRoots: [approved],
      artifact: { seatId: "s1", attemptId: 1, taskId: "t1", path: outside },
    });
    assert.equal(badRoot.ok, false);
    assert.equal(badRoot.code, "ARTIFACT_UNVERIFIED");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
