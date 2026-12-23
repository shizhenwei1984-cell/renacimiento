import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createEntryContext,
  resolveTransitiveSkillGraph,
  resolveSkillTarget,
  evaluateOperationGate,
  loadOperationsContract,
  resolveRoleConfig,
  planRoleBindings,
  createInitialPhaseLedger,
  reducePhase,
  FileLedgerStore,
  buildCoordinatorBrief,
  buildWorkerBrief,
  buildBlindedCandidateBrief,
  discoverAdapters,
} from "../runtime/index.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Scenario 1: Transitive cross-entry resolution preserving one EntryContext
test("S1: transitive skill resolution binds teach->how, figure-it-out->architect->arena, no-prose->eval.md", () => {
  const ctx = createEntryContext({
    adapterId: "octopus",
    adapterVersion: "0.1.0",
    bundleRevision: "test-rev",
    canonicalCoreRoot: REPO_ROOT,
    roleConfigRef: null,
    distributionMode: "owned_tree",
  });

  const graph = resolveTransitiveSkillGraph(ctx);
  assert.equal(graph.skillCount, 58);
  assert.equal(graph.playbookCount, 22);
  assert.deepEqual(graph.unresolved, []);

  assert.ok(graph.reachableFrom("teach").includes("how"));
  assert.ok(graph.reachableFrom("figure-it-out").includes("architect"));
  assert.ok(graph.reachableFrom("figure-it-out").includes("show-me-your-work"));
  assert.ok(graph.reachableFrom("no-prose").includes("poteto-mode/playbooks/eval.md"));

  const resolved = resolveSkillTarget(ctx, "no-prose", "../poteto-mode/playbooks/eval.md");
  assert.equal(resolved.entryContext.adapterId, "octopus");
  assert.ok(resolved.absolutePath.endsWith("skills/poteto-mode/playbooks/eval.md"));
  assert.throws(() => resolveSkillTarget(ctx, "no-prose", "../../../../etc/passwd"), /escapes canonicalCoreRoot/);
});

// Scenario 2: Invalid/corrupt role config -> fail-closed BLOCKED; whole-doc precedence & trust ceiling
test("S2: invalid role config fails closed (BLOCKED), Octopus forbids user defaults, project cannot expand trust", () => {
  const tmp = makeTempDir("renacimiento-roles-");
  try {
    const badPath = path.join(tmp, "bad.json");
    fs.writeFileSync(badPath, "{ broken json");
    const badRes = resolveRoleConfig({
      adapter: { id: "octopus", allowUserDefaultRoles: false },
      explicitPath: badPath,
      projectRoot: tmp,
      userConfigDir: tmp,
    });
    assert.equal(badRes.status, "BLOCKED");
    assert.equal(badRes.code, "INVALID_ROLE_CONFIG");

    // Octopus disallows user-default fallback
    const userDir = path.join(tmp, "user");
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(
      path.join(userDir, "roles.octopus.json"),
      JSON.stringify({ schemaVersion: 1, adapterId: "octopus", budget: "medium", roles: {} })
    );
    const octNoUser = resolveRoleConfig({
      adapter: { id: "octopus", allowUserDefaultRoles: false },
      projectRoot: path.join(tmp, "proj-empty"),
      userConfigDir: userDir,
    });
    assert.equal(octNoUser.status, "ABSENT");

    // Project policy attempting to expand trust ceiling fails closed
    const projDir = path.join(tmp, "proj-trust");
    fs.mkdirSync(path.join(projDir, ".renacimiento"), { recursive: true });
    fs.writeFileSync(
      path.join(projDir, ".renacimiento", "roles.se.json"),
      JSON.stringify({
        schemaVersion: 1,
        adapterId: "se",
        budget: "medium",
        trustOverride: { allowBypass: true },
        roles: {},
      })
    );
    const trustRes = resolveRoleConfig({
      adapter: { id: "se", allowUserDefaultRoles: true },
      projectRoot: projDir,
      userConfigDir: userDir,
    });
    assert.equal(trustRes.status, "BLOCKED");
    assert.equal(trustRes.code, "TRUST_EXPANSION_FORBIDDEN");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// Scenario 3: Preventive confinement vs verified placement negative tests
test("S3: materialized snapshot with isolation_enforced=false blocks confinement ops; audit guard rejected for read_only_enforced", () => {
  const ops = loadOperationsContract(REPO_ROOT);

  // (a) Snapshot materialized=true but isolation_enforced=false blocks independent_confined op
  const snapshotNotConfined = evaluateOperationGate(ops, "eval.blinded_candidate", {
    adapterId: "octopus",
    adapterVersion: "0.1.0",
    activeSurface: "gui",
    durableStorePermitted: true,
    isolationEnforced: false,
    snapshotMaterialized: true,
    readOnlyPreventive: false,
    readOnlyAuditGuard: true,
    canSuppressBlindedMetadata: true,
    rawFileOpenTranscript: true,
    scopedTranscriptSummary: true,
    crossVendorAvailable: true,
  });
  assert.equal(snapshotNotConfined.allowed, false);
  assert.equal(snapshotNotConfined.status, "BLOCKED");
  assert.match(snapshotNotConfined.reasons.join(" "), /confinement|isolation_enforced/i);

  // (b) Audit-only readonly guard cannot satisfy read_only_enforced
  const auditOnlyForHardRo = evaluateOperationGate(ops, "arena.cross_judge", {
    adapterId: "se",
    adapterVersion: "0.1.0",
    activeSurface: "cli",
    durableStorePermitted: true,
    isolationEnforced: true,
    snapshotMaterialized: true,
    readOnlyPreventive: false,
    readOnlyAuditGuard: true,
    canSuppressBlindedMetadata: true,
    rawFileOpenTranscript: true,
    scopedTranscriptSummary: true,
    crossVendorAvailable: true,
  });
  assert.equal(auditOnlyForHardRo.allowed, false);
  assert.equal(auditOnlyForHardRo.status, "BLOCKED");

  // (c) Audit-only readonly guard IS permitted for explicitly typed read_only_audited op
  const auditAllowed = evaluateOperationGate(ops, "how.explore_audited", {
    adapterId: "se",
    adapterVersion: "0.1.0",
    activeSurface: "cli",
    durableStorePermitted: true,
    isolationEnforced: false,
    snapshotMaterialized: false,
    readOnlyPreventive: false,
    readOnlyAuditGuard: true,
    sessionOwnershipProven: true,
    canSuppressBlindedMetadata: false,
    rawFileOpenTranscript: false,
    scopedTranscriptSummary: false,
    crossVendorAvailable: false,
  });
  assert.equal(auditAllowed.allowed, true);
});

// Scenario 4: Dirty-source / placement digest mismatch -> worker self-check terminal blocked, denominator preserved
test("S4: placement or dirty-source digest mismatch transitions seat to settled_blocked while preserving denominator", () => {
  let state = createInitialPhaseLedger({
    runId: "run-1",
    phaseId: "phase-interrogate",
    operationId: "interrogate.adversary",
    joinPolicy: "all",
    sourceIdentity: {
      gitRoot: "/repo",
      headSha: "abc1234",
      scope: "dirty_working_tree",
      sourceDigest: "sha256:expected-digest",
      snapshotId: "snap-1",
    },
    seats: [{ seatId: "seat-1" }, { seatId: "seat-2" }],
  });

  state = reducePhase(state, {
    type: "GROUP_LAUNCH_INTENT",
    effectKey: "eff-launch-1",
    requestDigest: "req-1",
    seatIds: ["seat-1", "seat-2"],
  }).nextState;

  state = reducePhase(state, {
    type: "SEAT_ADMITTED",
    eventId: "e-adm-1",
    seatId: "seat-1",
    attemptId: 1,
    taskId: "t-1",
    deliveryId: "d-1",
    effectiveAuthority: "write_isolated",
    effectivePlacement: { root: "/wt/seat-1", isolationEnforced: true, snapshotId: "snap-1" },
  }).nextState;

  state = reducePhase(state, {
    type: "SEAT_SELF_CHECK_FAILED",
    eventId: "e-chk-1",
    seatId: "seat-1",
    attemptId: 1,
    deliveryId: "d-1",
    observedDigest: "sha256:wrong-digest",
    reason: "sourceDigest mismatch",
  }).nextState;

  assert.equal(Object.keys(state.seats).length, 2, "denominator must remain 2");
  assert.equal(state.seats["seat-1"].status, "settled_blocked");
  assert.equal(state.seats["seat-1"].verdict, "BLOCKED");
});

// Scenario 5: Crash-safe ambiguous launch (including fast finish-before-recovery)
test("S5: crash after send before receipt never blindly replays when host lacks completed+inflight correlation", () => {
  let state = createInitialPhaseLedger({
    runId: "run-crash",
    phaseId: "phase-1",
    operationId: "swarm.write_slice",
    joinPolicy: "all",
    seats: [{ seatId: "s1" }],
  });

  const intent = reducePhase(state, {
    type: "GROUP_LAUNCH_INTENT",
    effectKey: "eff-s1",
    requestDigest: "digest-s1",
    seatIds: ["s1"],
  });
  state = intent.nextState;
  assert.equal(state.pendingEffects["eff-s1"].status, "in_flight");

  // Crash happened before receipt; recovery probe reports host dedup only covers unfinished tasks
  const recovered = reducePhase(state, {
    type: "UNCERTAIN_LAUNCH_RECONCILED",
    eventId: "e-rec-1",
    effectKey: "eff-s1",
    correlationProof: "unverifiable_fast_finish",
  });
  state = recovered.nextState;

  assert.equal(state.seats["s1"].status, "settled_blocked");
  assert.equal(state.seats["s1"].verdict, "BLOCKED");
  assert.equal(recovered.effects.some((e) => e.type === "LAUNCH_GROUP"), false, "must never auto-replay");
  assert.equal(Object.keys(state.seats).length, 1);
});

// Scenario 6: Scoped dedup & stale delivery (identical reportKey from two distinct workers both accepted)
test("S6: stale deliveryId ignored, duplicate scoped key idempotent, identical reportKey from two workers both accepted", () => {
  let state = createInitialPhaseLedger({
    runId: "run-dedup",
    phaseId: "phase-swarm",
    operationId: "swarm.readonly_slice",
    joinPolicy: "all",
    seats: [{ seatId: "w1" }, { seatId: "w2" }],
  });

  state = reducePhase(state, {
    type: "GROUP_LAUNCH_INTENT",
    effectKey: "eff-1",
    requestDigest: "d-1",
    seatIds: ["w1", "w2"],
  }).nextState;

  state = reducePhase(state, {
    type: "SEAT_ADMITTED",
    eventId: "adm-1",
    seatId: "w1",
    attemptId: 1,
    taskId: "task-w1",
    deliveryId: "dlv-w1-1",
    effectiveAuthority: "read_only_enforced",
  }).nextState;

  state = reducePhase(state, {
    type: "SEAT_ADMITTED",
    eventId: "adm-2",
    seatId: "w2",
    attemptId: 1,
    taskId: "task-w2",
    deliveryId: "dlv-w2-1",
    effectiveAuthority: "read_only_enforced",
  }).nextState;

  // Stale deliveryId rejected
  const stale = reducePhase(state, {
    type: "SEAT_REPORT",
    eventId: "rep-stale",
    seatId: "w1",
    attemptId: 1,
    taskId: "task-w1",
    channel: "reply_thread",
    reportKey: "final-report",
    deliveryId: "dlv-OLD",
    transportStatus: "agreed",
    verdict: "PASS",
    evidence: { sha: "abc", method: "unit" },
  });
  assert.equal(stale.nextState.seats["w1"].status, "running");

  // Worker 1 submits reportKey="final-report"
  state = reducePhase(state, {
    type: "SEAT_REPORT",
    eventId: "rep-w1-a",
    seatId: "w1",
    attemptId: 1,
    taskId: "task-w1",
    channel: "reply_thread",
    reportKey: "final-report",
    deliveryId: "dlv-w1-1",
    transportStatus: "agreed",
    verdict: "PASS",
    evidence: { sha: "abc", method: "unit" },
  }).nextState;
  assert.equal(state.seats["w1"].status, "settled_pass");

  // Duplicate from worker 1 with same scoped key is idempotent
  const dupCountBefore = state.consumedReportKeys.length;
  state = reducePhase(state, {
    type: "SEAT_REPORT",
    eventId: "rep-w1-dup",
    seatId: "w1",
    attemptId: 1,
    taskId: "task-w1",
    channel: "reply_thread",
    reportKey: "final-report",
    deliveryId: "dlv-w1-1",
    transportStatus: "agreed",
    verdict: "ISSUES",
    evidence: { sha: "abc", method: "unit" },
  }).nextState;
  assert.equal(state.seats["w1"].status, "settled_pass");
  assert.equal(state.consumedReportKeys.length, dupCountBefore);

  // Worker 2 submits IDENTICAL bare reportKey="final-report" -> MUST BE ACCEPTED!
  state = reducePhase(state, {
    type: "SEAT_REPORT",
    eventId: "rep-w2",
    seatId: "w2",
    attemptId: 1,
    taskId: "task-w2",
    channel: "reply_thread",
    reportKey: "final-report",
    deliveryId: "dlv-w2-1",
    transportStatus: "agreed",
    verdict: "PASS",
    evidence: { sha: "abc", method: "unit" },
  }).nextState;
  assert.equal(state.seats["w2"].status, "settled_pass");
  assert.equal(state.phaseStatus, "settled");
});

// Scenario 7: SE single-command launchGroup(orderedSeats) + missing role preserved in denominator
test("S7: SE launchGroup submits 2 ordered roles in one keyed command and retains missing role in denominator", async () => {
  const adapters = await discoverAdapters(REPO_ROOT);
  const se = adapters.get("se");
  assert.ok(se, "adapters/se must be discovered");

  const receipt = await se.driver.launchGroup({
    effectKey: "se-team-key-1",
    phaseId: "p-se",
    orderedSeats: [
      { seatId: "role-1", role: "worker", flags: ["--reasoning", "high"], brief: "Slice 1" },
      { seatId: "role-2", role: "worker", flags: ["--reasoning", "medium"], brief: "Slice 2", simulateMissing: true },
    ],
  });

  assert.equal(receipt.commandCount, 1, "SE must submit all roles in ONE command");
  assert.equal(receipt.groupKey, "se-team-key-1");
  assert.equal(receipt.admissions.length, 2, "missing role must still appear in admissions");
  assert.equal(receipt.admissions[0].admitted, true);
  assert.equal(receipt.admissions[1].admitted, false);
  assert.equal(receipt.admissions[1].reason, "MISSING_ROLE_IN_GROUP");
});

// Scenario 8: Correlated host waits (Octopus rotates delivery, T3 stale run rejected, Paseo preserves subscription)
test("S8: correlated waits handle Octopus delivery rotation, T3 stale-run rejection, and Paseo in-place permission", () => {
  let state = createInitialPhaseLedger({
    runId: "run-cur",
    phaseId: "p-wait",
    operationId: "feature.worker",
    joinPolicy: "all",
    seats: [{ seatId: "oct" }, { seatId: "t3" }, { seatId: "paseo" }],
  });

  for (const [idx, seatId] of ["oct", "t3", "paseo"].entries()) {
    state = reducePhase(state, {
      type: "SEAT_ADMITTED",
      eventId: `adm-${seatId}`,
      seatId,
      attemptId: 1,
      taskId: `task-${idx}`,
      deliveryId: `dlv-${seatId}-1`,
      effectiveAuthority: "write_isolated",
    }).nextState;
  }

  // (a) Octopus needs_input -> answer rotates activeDeliveryId
  state = reducePhase(state, {
    type: "HOST_REQUEST_OPENED",
    eventId: "req-oct",
    seatId: "oct",
    request: {
      kind: "question",
      ownerRunId: "run-cur",
      ownerSeatId: "oct",
      nativeRequestId: "notice-1",
      permittedResponder: "coordinator",
    },
  }).nextState;
  assert.equal(state.seats["oct"].status, "awaiting_input");

  state = reducePhase(state, {
    type: "HOST_REQUEST_ANSWERED",
    eventId: "ans-oct",
    seatId: "oct",
    ownerRunId: "run-cur",
    nativeRequestId: "notice-1",
    newDeliveryId: "dlv-oct-2",
  }).nextState;
  assert.equal(state.seats["oct"].status, "running");
  assert.equal(state.seats["oct"].activeDeliveryId, "dlv-oct-2");

  // (b) T3 exit-2 pending request from an EARLIER run is rejected/blocked
  const t3Stale = reducePhase(state, {
    type: "HOST_REQUEST_OPENED",
    eventId: "req-t3-stale",
    seatId: "t3",
    request: {
      kind: "permission",
      ownerRunId: "run-EARLIER",
      ownerSeatId: "t3",
      nativeRequestId: "t3-wait-old",
      permittedResponder: "coordinator",
    },
  });
  state = t3Stale.nextState;
  assert.equal(state.seats["t3"].status, "settled_blocked");
  assert.equal(state.seats["t3"].verdict, "BLOCKED");

  // (c) Paseo permission checkpoint correlates (childId, requestId) and preserves delivery/subscription
  state = reducePhase(state, {
    type: "HOST_REQUEST_OPENED",
    eventId: "req-paseo",
    seatId: "paseo",
    request: {
      kind: "permission",
      ownerRunId: "run-cur",
      ownerSeatId: "paseo",
      nativeRequestId: "paseo-perm-9",
      permittedResponder: "coordinator",
    },
  }).nextState;
  state = reducePhase(state, {
    type: "HOST_REQUEST_ANSWERED",
    eventId: "ans-paseo",
    seatId: "paseo",
    ownerRunId: "run-cur",
    nativeRequestId: "paseo-perm-9",
    // No newDeliveryId: Paseo preserves subscription in place
  }).nextState;
  assert.equal(state.seats["paseo"].status, "running");
  assert.equal(state.seats["paseo"].activeDeliveryId, "dlv-paseo-1");
});

// Scenario 9: Duplicate settlement wake & failed/ambiguous wake delivery -> reconcile without reseal
test("S9: failed or duplicate wake never reseals and triggers exact-ID reconciliation", () => {
  let state = createInitialPhaseLedger({
    runId: "run-wake",
    phaseId: "p-wake",
    operationId: "swarm.readonly_slice",
    joinPolicy: "all",
    seats: [{ seatId: "s1" }],
  });

  state = reducePhase(state, {
    type: "SEAT_ADMITTED",
    eventId: "e1",
    seatId: "s1",
    attemptId: 1,
    taskId: "t1",
    deliveryId: "d1",
    effectiveAuthority: "read_only_enforced",
  }).nextState;

  const sealFail = reducePhase(state, {
    type: "PHASE_SEALED",
    eventId: "seal-1",
    wakeStatus: "failed",
  });
  state = sealFail.nextState;
  assert.equal(state.wakeState.status, "failed");
  assert.equal(sealFail.effects.some((e) => e.type === "RECONCILE_EXACT_IDS"), true);
  assert.equal(sealFail.effects.some((e) => e.type === "SEAL_PHASE"), false);

  // Duplicate wake event is ignored cleanly
  const wake1 = reducePhase(state, { type: "WAKE_RECEIVED", eventId: "w-1", wakeId: "wk-1" });
  const wake2 = reducePhase(wake1.nextState, { type: "WAKE_RECEIVED", eventId: "w-2", wakeId: "wk-1" });
  assert.equal(wake2.effects.length, 0);
});

// Scenario 10: Partial admission, swarm 1-retry evidence gap, and agreed(ISSUES) != PASS
test("S10: swarm allows 1 evidence respawn then marks gap; agreed(ISSUES) settles as ISSUES never PASS", () => {
  let state = createInitialPhaseLedger({
    runId: "run-swarm",
    phaseId: "p-swarm",
    operationId: "swarm.readonly_slice",
    joinPolicy: "all",
    requireEvidenceFields: ["sha", "method"],
    seats: [{ seatId: "s-gap" }, { seatId: "s-issues" }],
  });

  for (const seatId of ["s-gap", "s-issues"]) {
    state = reducePhase(state, {
      type: "SEAT_ADMITTED",
      eventId: `adm-${seatId}`,
      seatId,
      attemptId: 1,
      taskId: `t-${seatId}-1`,
      deliveryId: `d-${seatId}-1`,
      effectiveAuthority: "read_only_enforced",
    }).nextState;
  }

  // First missing evidence triggers exactly ONE respawn (attempt 2)
  const miss1 = reducePhase(state, {
    type: "SEAT_REPORT",
    eventId: "rep-miss-1",
    seatId: "s-gap",
    attemptId: 1,
    taskId: "t-s-gap-1",
    channel: "reply_thread",
    reportKey: "r1",
    deliveryId: "d-s-gap-1",
    transportStatus: "agreed",
    verdict: "PASS",
    evidence: {}, // missing sha & method
  });
  state = miss1.nextState;
  assert.equal(state.seats["s-gap"].attemptId, 2);
  assert.equal(miss1.effects.some((e) => e.type === "RESPAWN_SEAT"), true);

  // Admit attempt 2, second miss becomes explicit gap (not PASS)
  state = reducePhase(state, {
    type: "SEAT_ADMITTED",
    eventId: "adm-gap-2",
    seatId: "s-gap",
    attemptId: 2,
    taskId: "t-s-gap-2",
    deliveryId: "d-s-gap-2",
    effectiveAuthority: "read_only_enforced",
  }).nextState;
  const miss2 = reducePhase(state, {
    type: "SEAT_REPORT",
    eventId: "rep-miss-2",
    seatId: "s-gap",
    attemptId: 2,
    taskId: "t-s-gap-2",
    channel: "reply_thread",
    reportKey: "r2",
    deliveryId: "d-s-gap-2",
    transportStatus: "agreed",
    verdict: "PASS",
    evidence: {},
  });
  state = miss2.nextState;
  assert.equal(state.seats["s-gap"].status, "settled_gap");
  assert.equal(state.seats["s-gap"].verdict, "GAP");
  assert.equal(miss2.effects.some((e) => e.type === "RESPAWN_SEAT"), false);

  // agreed + ISSUES settles as settled_issues, NEVER PASS
  state = reducePhase(state, {
    type: "SEAT_REPORT",
    eventId: "rep-issues",
    seatId: "s-issues",
    attemptId: 1,
    taskId: "t-s-issues-1",
    channel: "reply_thread",
    reportKey: "r-iss",
    deliveryId: "d-s-issues-1",
    transportStatus: "agreed",
    verdict: "ISSUES",
    evidence: { sha: "abc", method: "probe" },
  }).nextState;
  assert.equal(state.seats["s-issues"].status, "settled_issues");
  assert.equal(state.seats["s-issues"].verdict, "ISSUES");
  assert.notEqual(state.overallVerdict, "PASS");
});

// Scenario 11: Blinded candidate precedence & complete 10-word eval exclusion check
test("S11: blinded candidate overrides generic worker kickoff, enforces all 10 eval words, supports zero-skills control", () => {
  // Normal worker gets worker.md kickoff + no-recursion
  const worker = buildWorkerBrief({
    workerCoreRoot: "/wt/core",
    goal: "Fix parser bug",
    authority: { mode: "write_isolated", enforcement: "preventive_before_release", recursion: "forbidden" },
    sourceIdentity: { gitRoot: "/wt", headSha: "abc", scope: "clean_head", sourceDigest: "sha256:1" },
  });
  assert.match(worker.prompt, /worker\.md/);
  assert.match(worker.prompt, /recursion is forbidden/i);

  // Blinded candidate MUST NOT include worker.md/SKILL.md or reporting metadata
  const blindedOk = buildBlindedCandidateBrief({
    organicPrompt: "Add JSON export to the ledger parser.",
    visiblePaths: ["src/parser.mjs", "README.md"],
    injectedSkills: [], // no-prose zero-skills control arm
    transportCanHideMetadata: true,
    outOfBandMeta: { batchId: "b1", seatId: "c1" },
  });
  assert.equal(blindedOk.status, "OK");
  assert.doesNotMatch(blindedOk.prompt, /worker\.md|SKILL\.md|batchId|seatId|eval|candidate|arena/i);
  assert.deepEqual(blindedOk.outOfBandMeta, { batchId: "b1", seatId: "c1" });

  // Visible score.md violates complete 10-word exclusion list
  const badFile = buildBlindedCandidateBrief({
    organicPrompt: "Add JSON export.",
    visiblePaths: ["src/parser.mjs", "notes/score.md"],
    injectedSkills: [],
    transportCanHideMetadata: true,
  });
  assert.equal(badFile.status, "BLOCKED");
  assert.equal(badFile.code, "BLINDING_CONTAMINATION");
  assert.ok(badFile.violations.some((v) => v.token === "score"));

  // Transport unable to hide metadata -> BLOCKED
  const leakyTransport = buildBlindedCandidateBrief({
    organicPrompt: "Add JSON export.",
    visiblePaths: ["src/parser.mjs"],
    injectedSkills: [],
    transportCanHideMetadata: false,
  });
  assert.equal(leakyTransport.status, "BLOCKED");
  assert.equal(leakyTransport.code, "BLINDING_TRANSPORT_LEAK");
});

// Scenario 12: Typed role resolution, single-pass budget scaling, fixed roles, vendor verification
test("S12: typed roles scale budget once from baseline, preserve fixed roles, verify vendor independence", () => {
  const plan = planRoleBindings({
    config: {
      schemaVersion: 1,
      adapterId: "octopus",
      budget: "small", // 2 steps down from xhigh -> medium
      roles: {
        featureRefactoring: {
          cardinality: "scalar",
          binding: { kind: "explicit", target: { peer: "codex" }, model: "model-alpha", options: { effort: "xhigh" } },
        },
        commentReview: {
          cardinality: "scalar",
          budgetFixed: true,
          binding: { kind: "explicit", target: { peer: "codex" }, model: "model-alpha", options: { effort: "high" } },
        },
        arenaCrossJudgePool: {
          cardinality: "preference_pool",
          pool: [
            { kind: "inherit_parent" },
            { kind: "explicit", target: { peer: "peer-a" }, model: "m1" },
            { kind: "explicit", target: { peer: "peer-b" }, model: "m2" },
          ],
        },
      },
    },
    advertisedCatalog: {
      codex: { vendor: "vendor-x", effortLadder: ["low", "medium", "high", "xhigh"] },
      "peer-a": { vendor: "vendor-parent" },
      "peer-b": { vendor: "vendor-other" },
    },
    parentVendor: "vendor-parent",
  });

  assert.equal(plan.status, "OK");
  assert.equal(plan.resolved.featureRefactoring.requested.options.effort, "medium");
  assert.equal(plan.resolved.commentReview.requested.options.effort, "high", "fixed role must not scale");
  assert.equal(plan.resolved.arenaCrossJudgePool.selected.target.peer, "peer-b", "must skip inherit_parent and same-vendor peer-a");
});

// Scenario 13: Third dummy adapter discovered purely by directory scan
test("S13: directory discovery loads octopus, se, and _fixture-dummy with zero central switch", async () => {
  const adapters = await discoverAdapters(REPO_ROOT);
  assert.ok(adapters.has("octopus"));
  assert.ok(adapters.has("se"));
  assert.ok(adapters.has("_fixture-dummy"));

  const dummy = adapters.get("_fixture-dummy");
  const probe = await dummy.driver.probeRuntime({ workspaceRoot: REPO_ROOT });
  assert.equal(probe.adapterId, "_fixture-dummy");
  assert.equal(probe.durableStorePermitted, true);
});
