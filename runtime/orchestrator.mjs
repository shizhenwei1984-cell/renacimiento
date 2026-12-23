import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { resolveActiveAde, validateResumePin } from "./ade-resolver.mjs";
import { loadAdapter } from "./discovery.mjs";
import { createInitialPhaseLedger, reducePhase, selectNextLaunchWindow } from "./dispatch-reducer.mjs";
import { composeEvidence, measureDurableStore, measureReadOnlyAuditGuard } from "./evidence.mjs";
import { evaluateOperationGate, loadOperationsContract, verifyAdmission, verifySourceReceipt } from "./gate.mjs";
import { HostOperationJournal, computeEffectKey, digestRequest } from "./host-op.mjs";
import { HostCallPendingError, UncertainLaunchError, createJournaledHostPort } from "./host-port.mjs";
import { RunLedgerStore, resolveDataRoot, resolveStateRoot } from "./ledger-store.mjs";
import { parseWorkerReport } from "./report.mjs";

export function verdictToCliExit(verdict) {
  if (verdict === "PASS") return 0;
  if (verdict === "ISSUES" || verdict === "INCOMPLETE") return 7;
  if (verdict === "BLOCKED") return 3;
  return 1;
}

function detectInstalledBundleMeta(repoRoot) {
  const bmPath = path.join(repoRoot, "bundle-manifest.json");
  if (!fs.existsSync(bmPath)) return null;
  try {
    const bm = JSON.parse(fs.readFileSync(bmPath, "utf8"));
    return {
      bundleRevision: bm.bundleRevision ?? null,
      bundleRoot: path.resolve(repoRoot),
    };
  } catch {
    return null;
  }
}

function runReadonlyGuard(repoRoot, action, projectRoot, snapshotFile) {
  const guard = path.join(repoRoot, "shared", "readonly_guard.py");
  if (!fs.existsSync(guard)) return { ok: false, violations: ["readonly_guard.py missing"] };
  const args = action === "snapshot" ? [guard, "snapshot", "--repo", projectRoot, "--out", snapshotFile] : [guard, "verify", "--repo", projectRoot, "--baseline", snapshotFile];
  const res = spawnSync("python3", args, { encoding: "utf8" });
  if (res.status === 0) return { ok: true, violations: [] };
  return { ok: false, violations: [res.stdout.trim() || res.stderr.trim() || `readonly_guard exit ${res.status}`] };
}

async function advancePhaseExecution({
  repoRoot,
  projectRoot,
  ledgerStore,
  journal,
  ledger,
  adapter,
  hostPort,
  phaseSpec,
  env,
}) {
  const contract = loadOperationsContract(repoRoot);
  const opSpec = Object.hasOwn(contract.operations, phaseSpec.operationId)
    ? contract.operations[phaseSpec.operationId]
    : null;
  if (!opSpec) {
    return { status: "BLOCKED", code: "GATE_UNSATISFIED", cliExit: 3, runId: ledger.runId, reasons: [`Unknown operationId: ${phaseSpec.operationId}`] };
  }

  const auditRequired = opSpec.authority === "read_only_audited" || Boolean(phaseSpec.auditRequired);
  const independentPlacement = opSpec.placement !== "shared";
  const confinementRequired = opSpec.placement === "independent_confined" || opSpec.placement === "blinded_sanitized";
  const requestedAuthority = phaseSpec.requestedAuthority ?? opSpec.authority;

  if (!ledger.launched) {
    const coreEv = {
      ...measureDurableStore(ledgerStore.runDir),
      ...measureReadOnlyAuditGuard(repoRoot),
    };
    const hostEv = await adapter.driver.probeRuntime({
      workspaceRoot: projectRoot,
      route: ledger.pinnedDomain.route,
      hostPort,
    });
    const evidence = composeEvidence({ core: coreEv, host: hostEv });
    const gate = evaluateOperationGate(contract, phaseSpec.operationId, evidence);
    if (!gate.allowed) {
      return { status: "BLOCKED", code: gate.code, cliExit: 3, runId: ledger.runId, reasons: gate.reasons, disclosures: gate.disclosures };
    }

    if (auditRequired && !ledger.auditBaselinePath) {
      const snapFile = path.join(ledgerStore.runDir, "readonly-baseline.json");
      const snapRes = runReadonlyGuard(repoRoot, "snapshot", projectRoot, snapFile);
      if (snapRes.ok) {
        ledger.auditBaselinePath = snapFile;
        ledgerStore.saveAtomic(ledger);
      }
    }

    if (typeof adapter.driver.prepareSource === "function" && phaseSpec.sourceExpected) {
      const srcReceipt = await adapter.driver.prepareSource({
        workspaceRoot: projectRoot,
        hostPort,
      });
      const srcCheck = verifySourceReceipt(phaseSpec.sourceExpected, srcReceipt);
      if (!srcCheck.ok) {
        return { status: "BLOCKED", code: srcCheck.code, cliExit: 3, runId: ledger.runId, errors: srcCheck.errors };
      }
    }

    // Select ONLY the active launch window so overflow seats stay "queued" (C07).
    // Persist activeWindowSeatIds / activeWindowEffectKey so exit-10 continuations resume the same window (C14).
    const maxWindow = ledger.maxConcurrent ?? phaseSpec.seats?.length ?? 8;
    const windowSeatIds =
      Array.isArray(ledger.activeWindowSeatIds) && ledger.activeWindowSeatIds.length > 0
        ? ledger.activeWindowSeatIds
        : selectNextLaunchWindow(ledger, maxWindow);
    const windowSeats = (phaseSpec.seats ?? []).filter((s) => windowSeatIds.includes(s.seatId));

    const effectKey =
      ledger.activeWindowEffectKey ??
      computeEffectKey({
        scopeKind: "run",
        scopeId: ledger.runId,
        phaseId: phaseSpec.phaseId,
        effectKind: "launchGroup",
        seats: windowSeatIds,
        attemptId: 1,
        window: 0,
        ordinal: 0,
      });

    if (!ledger.groupLaunched) {
      if (!ledger.activeWindowEffectKey) {
        const requestDigest = digestRequest({ runId: ledger.runId, phaseId: phaseSpec.phaseId, seatIds: windowSeatIds });
        ledger = reducePhase(ledger, {
          type: "GROUP_LAUNCH_INTENT",
          effectKey,
          requestDigest,
          seatIds: windowSeatIds,
        }).nextState;
        ledger.activeWindowSeatIds = windowSeatIds;
        ledger.activeWindowEffectKey = effectKey;
        ledgerStore.saveAtomic(ledger);
      }

      if (typeof adapter.driver.openPhase === "function" && !ledger.phaseOpened) {
        const openRes = await adapter.driver.openPhase({
          phaseId: phaseSpec.phaseId,
          idempotencyKey: `${effectKey}-open`,
          hostPort,
        });
        ledger.phaseOpened = true;
        ledger.batchId = openRes?.batchId ?? null;
        ledgerStore.saveAtomic(ledger);
      }

      const launchRes = await adapter.driver.launchGroup({
        runId: ledger.runId,
        phaseId: phaseSpec.phaseId,
        batchId: ledger.batchId ?? undefined,
        route: ledger.pinnedDomain.route,
        effectKey,
        orderedSeats: windowSeats,
        placement: phaseSpec.placement ?? opSpec.placement,
        authorization: phaseSpec.authorization ?? null,
        worktree: phaseSpec.worktree ?? projectRoot,
        workspaceRoot: projectRoot,
        runStorageDir: ledgerStore.runDir,
        hostPort,
      });

      // Honor driver BLOCKED refusals instead of reporting RUNNING (C15)
      if (launchRes?.status === "BLOCKED") {
        return {
          status: "BLOCKED",
          code: launchRes.code ?? "HOST_UNAVAILABLE",
          cliExit: 3,
          runId: ledger.runId,
          reason: launchRes.reason,
        };
      }

      // Keep any driver-reported queued seats in "queued" state (C07)
      for (const qId of launchRes?.queuedSeatIds ?? []) {
        if (ledger.seats[qId] && ledger.seats[qId].status === "launching") {
          ledger.seats[qId].status = "queued";
        }
      }

      for (const adm of launchRes.admissions ?? []) {
        if (adm.status === "BLOCKED") {
          ledger = reducePhase(ledger, {
            type: "SEAT_ADMISSION_FAILED",
            seatId: adm.seatId,
            reason: adm.code ?? adm.reason ?? "admission_blocked",
          }).nextState;
          continue;
        }
        const check = verifyAdmission(
          {
            freshSeat: true,
            authority: requestedAuthority,
            confinementRequired,
            independentPlacement,
            callerRoot: projectRoot,
          },
          adm
        );
        if (!check.ok || adm.accepted === false || adm.admitted === false) {
          ledger = reducePhase(ledger, {
            type: "SEAT_ADMISSION_FAILED",
            seatId: adm.seatId,
            reason: check.ok ? adm.reason : check.errors.join("; "),
          }).nextState;
        } else {
          ledger = reducePhase(ledger, {
            type: "SEAT_ADMITTED",
            effectKey,
            seatId: adm.seatId,
            attemptId: 1,
            taskId: adm.taskId,
            sessionId: adm.sessionId ?? null,
            threadId: adm.threadId ?? null,
            deliveryId: adm.deliveryId ?? null,
            effectiveAuthority: adm.effectiveAuthority ?? null,
            effectivePlacement: adm.effectivePlacement ?? null,
          }).nextState;
        }
      }
      ledger.groupLaunched = true;
      ledgerStore.saveAtomic(ledger);
    }

    if (typeof adapter.driver.sealPhase === "function" && !ledger.sealed) {
      const admittedCount = Object.values(ledger.seats).filter((s) => s.status === "running").length;
      const sealRes = await adapter.driver.sealPhase({
        batchId: ledger.batchId,
        phaseId: phaseSpec.phaseId,
        expectedCount: admittedCount,
        idempotencyKey: `${effectKey}-seal`,
        hostPort,
      });
      ledger = reducePhase(ledger, {
        type: "PHASE_SEALED",
        wakeStatus: sealRes?.wakeStatus ?? "armed",
        deliveryRef: sealRes?.deliveryRef ?? null,
      }).nextState;
      ledgerStore.saveAtomic(ledger);
    }
    ledger.launched = true;
    ledgerStore.saveAtomic(ledger);
  }

  // Execute RUN_AUDIT_GUARD if reducer entered awaiting_audit (C08)
  if (ledger.phaseStatus === "awaiting_audit" && ledger.auditBaselinePath) {
    const verify = runReadonlyGuard(repoRoot, "verify", projectRoot, ledger.auditBaselinePath);
    ledger = reducePhase(ledger, {
      type: "AUDIT_GUARD_RESULT",
      clean: verify.ok,
      violations: verify.violations,
    }).nextState;
    ledgerStore.saveAtomic(ledger);
  }

  if (ledger.phaseStatus === "settled") {
    return {
      status: "SETTLED",
      verdict: ledger.overallVerdict,
      cliExit: verdictToCliExit(ledger.overallVerdict),
      runId: ledger.runId,
      ledger,
    };
  }

  return {
    status: "RUNNING",
    cliExit: 11,
    runId: ledger.runId,
    ledger,
  };
}

export async function startDispatchPhase({
  repoRoot,
  projectRoot = process.cwd(),
  stateRoot = resolveStateRoot(),
  dataRoot = resolveDataRoot(),
  explicitAdapter = null,
  explicitRoute = null,
  env = process.env,
  mcpInventory = { state: "unreported" },
  phaseSpec,
  inProcessMcp = null,
}) {
  const resolved = resolveActiveAde({
    repoRoot,
    explicitAdapter,
    explicitRoute,
    env,
    mcpInventory,
    projectRoot,
  });
  if (resolved.status !== "RESOLVED") return resolved;

  const contract = loadOperationsContract(repoRoot);
  const opSpec = Object.hasOwn(contract.operations, phaseSpec.operationId)
    ? contract.operations[phaseSpec.operationId]
    : null;
  if (!opSpec) {
    return { status: "BLOCKED", code: "GATE_UNSATISFIED", cliExit: 3, reasons: [`Unknown operationId: ${phaseSpec.operationId}`] };
  }

  const runId = phaseSpec.runId ?? `run-${crypto.randomBytes(6).toString("hex")}`;
  // Detect real content-addressed bundleRevision when running from an installed bundle (C06)
  const bundleMeta = detectInstalledBundleMeta(repoRoot);
  const pinnedDomain = {
    adapterId: resolved.adapterId,
    adapterVersion: resolved.adapterVersion,
    route: resolved.route,
    selectionSource: resolved.selectionSource,
    observedSignals: resolved.evidence,
    callerSessionId: phaseSpec.callerSessionId ?? null,
    hostIdentity: `${resolved.adapterId}:${resolved.route}`,
    providerInstance: phaseSpec.providerInstance ?? null,
    keyScope: { scope: "session", tokenRef: null },
    projectIdentity: projectRoot,
    profile: phaseSpec.profile ?? null,
    distributionMode: null,
    roleConfigRef: phaseSpec.roleConfigRef ?? null,
    configSha256: phaseSpec.configSha256 ?? null,
    bundleRevision: bundleMeta?.bundleRevision ?? phaseSpec.bundleRevision ?? resolved.adapterVersion,
    bundleRoot: bundleMeta?.bundleRoot ?? null,
    canonicalCoreRoot: path.resolve(repoRoot),
  };

  let journal;
  let ledgerStore;
  try {
    journal = new HostOperationJournal({ stateRoot, scopeKind: "run", scopeId: runId });
    journal.init({
      adapterId: resolved.adapterId,
      route: resolved.route,
      command: "dispatch.start",
      pinnedDomain,
    });
    ledgerStore = new RunLedgerStore({ stateRoot, dataRoot, projectRoot, runId });
  } catch (err) {
    return {
      status: err.code === "INVALID_NAME_COMPONENT" ? "REFUSED" : "BLOCKED",
      code: err.code ?? "DURABLE_STORE_UNAVAILABLE",
      cliExit: err.code === "INVALID_NAME_COMPONENT" ? 4 : 3,
      reason: err.message,
    };
  }

  let ledger =
    ledgerStore.load() ??
    createInitialPhaseLedger({
      runId,
      phaseId: phaseSpec.phaseId,
      operationId: phaseSpec.operationId,
      joinPolicy: phaseSpec.joinPolicy ?? "all",
      milestoneCount: phaseSpec.milestoneCount ?? null,
      milestoneRatio: phaseSpec.milestoneRatio ?? null,
      maxConcurrent: phaseSpec.maxConcurrent ?? null,
      auditRequired: opSpec.authority === "read_only_audited" || Boolean(phaseSpec.auditRequired),
      pinnedDomain,
      seats: phaseSpec.seats ?? [],
    });
  ledger.phaseSpec = phaseSpec;
  ledgerStore.saveAtomic(ledger);

  let adapter;
  try {
    adapter = await loadAdapter(repoRoot, resolved.adapterId);
  } catch (err) {
    return { status: "REFUSED", code: err.code ?? "ADAPTER_NOT_FOUND", cliExit: err.code === "USER_EDITED_TARGET" ? 4 : 3, reason: err.message };
  }

  const hostPort = createJournaledHostPort({
    journal,
    projectRoot,
    hostProcessEnv: adapter.manifest.hostProcessEnv ?? [],
    sourceEnv: env,
    inProcessMcp,
  });

  try {
    return await advancePhaseExecution({
      repoRoot,
      projectRoot,
      ledgerStore,
      journal,
      ledger,
      adapter,
      hostPort,
      phaseSpec,
      env,
    });
  } catch (err) {
    if (err instanceof HostCallPendingError) {
      return { ...err.relay, runId };
    }
    if (err instanceof UncertainLaunchError) {
      return { status: "BLOCKED", code: "UNCERTAIN_LAUNCH", cliExit: 3, runId, callId: err.callId };
    }
    return { status: "BLOCKED", code: err.code ?? "HOST_UNAVAILABLE", cliExit: 3, runId, reason: err.message };
  }
}

export function inspectDispatchStatus({ stateRoot = resolveStateRoot(), dataRoot = resolveDataRoot(), projectRoot, runId }) {
  let store;
  try {
    store = new RunLedgerStore({ stateRoot, dataRoot, projectRoot, runId });
  } catch (err) {
    return { status: "REFUSED", code: err.code ?? "INVALID_NAME_COMPONENT", cliExit: 4, reason: err.message };
  }
  const ledger = store.load();
  if (!ledger) {
    return { status: "BLOCKED", code: "TARGET_NOT_FOUND", cliExit: 4, reason: `Run "${runId}" not found` };
  }
  return {
    status: ledger.phaseStatus === "settled" ? "SETTLED" : "RUNNING",
    verdict: ledger.overallVerdict,
    cliExit: ledger.phaseStatus === "settled" ? verdictToCliExit(ledger.overallVerdict) : 0,
    runId,
    pinnedDomain: ledger.pinnedDomain,
    ledger,
  };
}

export async function resumeDispatchWithPinCheck({
  repoRoot = null,
  stateRoot = resolveStateRoot(),
  dataRoot = resolveDataRoot(),
  projectRoot,
  runId,
  explicitAdapter = null,
  explicitRoute = null,
  relayResults = null,
  wakePayload = null,
  reattestResult = { ok: true },
  env = process.env,
  inProcessMcp = null,
}) {
  let store;
  try {
    store = new RunLedgerStore({ stateRoot, dataRoot, projectRoot, runId });
  } catch (err) {
    return { status: "REFUSED", code: err.code ?? "INVALID_NAME_COMPONENT", cliExit: 4, reason: err.message };
  }
  let ledger = store.load();
  if (!ledger) {
    return { status: "BLOCKED", code: "TARGET_NOT_FOUND", cliExit: 4, reason: `Run "${runId}" not found` };
  }

  // Verify pinned bundle still exists on disk before resuming (C06)
  if (ledger.pinnedDomain?.bundleRoot && !fs.existsSync(ledger.pinnedDomain.bundleRoot)) {
    return {
      status: "BLOCKED",
      code: "BUNDLE_PIN_UNAVAILABLE",
      cliExit: 3,
      runId,
      reason: `Pinned bundle root missing: ${ledger.pinnedDomain.bundleRoot}`,
    };
  }

  const pinCheck = validateResumePin({
    pinnedDomain: ledger.pinnedDomain,
    explicitAdapter,
    explicitRoute,
    reattestResult,
  });
  if (!pinCheck.ok) {
    return { status: "BLOCKED", code: pinCheck.code, cliExit: 3, runId, reason: pinCheck.reason };
  }

  const journal = new HostOperationJournal({ stateRoot, scopeKind: "run", scopeId: runId });
  if (relayResults !== null) {
    const ing = journal.ingestRelayResults(relayResults);
    if (!ing.ok) return { status: "BLOCKED", ...ing, runId };
  } else if (ledger.launched) {
    // Advance read probe generation ONLY on a fresh post-launch resume turn (NOT while stepping through an active exit-10 relay, C14)
    journal.advanceReadProbeGeneration();
  }

  const effectiveRepoRoot = ledger.pinnedDomain?.bundleRoot ?? repoRoot ?? ledger.pinnedDomain?.canonicalCoreRoot;
  if (!effectiveRepoRoot || !fs.existsSync(effectiveRepoRoot)) {
    return { status: "BLOCKED", code: "BUNDLE_PIN_UNAVAILABLE", cliExit: 3, runId, reason: "Canonical core root unavailable" };
  }

  const adapter = await loadAdapter(effectiveRepoRoot, ledger.pinnedDomain.adapterId);
  const hostPort = createJournaledHostPort({
    journal,
    projectRoot,
    hostProcessEnv: adapter.manifest.hostProcessEnv ?? [],
    sourceEnv: env,
    inProcessMcp,
  });

  // If launch phase is still mid-continuation (e.g. MCP exit-10 step), continue advancing it! (C14)
  if (!ledger.launched && ledger.phaseSpec) {
    try {
      const res = await advancePhaseExecution({
        repoRoot: effectiveRepoRoot,
        projectRoot,
        ledgerStore: store,
        journal,
        ledger,
        adapter,
        hostPort,
        phaseSpec: ledger.phaseSpec,
        env,
      });
      return { ...res, warnings: pinCheck.warnings };
    } catch (err) {
      if (err instanceof HostCallPendingError) {
        return { ...err.relay, runId };
      }
      if (err instanceof UncertainLaunchError) {
        return { status: "BLOCKED", code: "UNCERTAIN_LAUNCH", cliExit: 3, runId, callId: err.callId };
      }
      return { status: "BLOCKED", code: err.code ?? "HOST_UNAVAILABLE", cliExit: 3, runId, reason: err.message };
    }
  }

  // Reconcile launched run via driver.reconcile if wake or active resume is called
  if (wakePayload !== null || ledger.phaseStatus === "open" || ledger.phaseStatus === "draining") {
    try {
      if (typeof adapter.driver.reconcile === "function") {
        const taskIds = Object.values(ledger.seats).map((s) => s.taskId).filter(Boolean);
        if (taskIds.length > 0) {
          const events = await adapter.driver.reconcile({ taskIds, hostPort });
          for (const ev of events ?? []) {
            if (ev.rawOutput && ev.seatId) {
              const seat = ledger.seats[ev.seatId];
              const parsed = parseWorkerReport(ev.rawOutput, { seatId: ev.seatId, attemptId: seat?.attemptId });
              if (parsed.ok) {
                ledger = reducePhase(ledger, {
                  type: "SEAT_REPORT",
                  seatId: ev.seatId,
                  attemptId: parsed.report.attemptId,
                  taskId: ev.taskId ?? seat?.taskId,
                  deliveryId: ev.deliveryId ?? seat?.activeDeliveryId,
                  reportKey: `${ev.seatId}-${parsed.report.attemptId}`,
                  transportStatus: parsed.report.verdict === "BLOCKED" ? "blocked" : "agreed",
                  verdict: parsed.report.verdict,
                  evidence: parsed.report.evidence,
                }).nextState;
              } else {
                ledger = reducePhase(ledger, {
                  type: "SEAT_OBSERVED",
                  seatId: ev.seatId,
                  attemptId: seat?.attemptId,
                  taskId: ev.taskId ?? seat?.taskId,
                  deliveryId: ev.deliveryId ?? seat?.activeDeliveryId,
                  nativeStatus: "done",
                }).nextState;
              }
            } else {
              ledger = reducePhase(ledger, ev).nextState;
            }
          }
          store.saveAtomic(ledger);
        }
      }
    } catch (err) {
      if (err instanceof HostCallPendingError) {
        return { ...err.relay, runId };
      }
      return { status: "BLOCKED", code: err.code ?? "HOST_UNAVAILABLE", cliExit: 3, runId, reason: err.message };
    }
  }

  return {
    status: ledger.phaseStatus === "settled" ? "SETTLED" : "RUNNING",
    verdict: ledger.overallVerdict,
    cliExit: ledger.phaseStatus === "settled" ? verdictToCliExit(ledger.overallVerdict) : 11,
    runId,
    warnings: pinCheck.warnings,
    ledger,
  };
}

export async function cancelDispatchRun({
  repoRoot,
  stateRoot = resolveStateRoot(),
  dataRoot = resolveDataRoot(),
  projectRoot,
  runId,
  env = process.env,
  inProcessMcp = null,
}) {
  let store;
  try {
    store = new RunLedgerStore({ stateRoot, dataRoot, projectRoot, runId });
  } catch (err) {
    return { status: "REFUSED", code: err.code ?? "INVALID_NAME_COMPONENT", cliExit: 4, reason: err.message };
  }
  let ledger = store.load();
  if (!ledger) {
    return { status: "BLOCKED", code: "TARGET_NOT_FOUND", cliExit: 4, reason: `Run "${runId}" not found` };
  }
  const effectiveRoot = ledger.pinnedDomain?.bundleRoot ?? repoRoot;
  const adapter = await loadAdapter(effectiveRoot, ledger.pinnedDomain.adapterId);
  const journal = new HostOperationJournal({ stateRoot, scopeKind: "run", scopeId: runId });
  const hostPort = createJournaledHostPort({ journal, projectRoot, hostProcessEnv: adapter.manifest.hostProcessEnv ?? [], sourceEnv: env, inProcessMcp });

  for (const seat of Object.values(ledger.seats)) {
    if (seat.taskId && typeof adapter.driver.cancelSeat === "function") {
      try {
        await adapter.driver.cancelSeat({ taskId: seat.taskId, hostPort });
      } catch (err) {
        if (err instanceof HostCallPendingError) return { ...err.relay, runId };
      }
    }
    ledger = reducePhase(ledger, {
      type: "SEAT_OBSERVED",
      seatId: seat.seatId,
      attemptId: seat.attemptId,
      taskId: seat.taskId,
      deliveryId: seat.activeDeliveryId,
      nativeStatus: "cancelled",
      reason: "operator_cancelled",
    }).nextState;
  }
  store.saveAtomic(ledger);
  return { status: "CANCELLED", verdict: ledger.overallVerdict, cliExit: 0, runId, ledger };
}

export async function answerDispatchRequest({
  repoRoot,
  stateRoot = resolveStateRoot(),
  dataRoot = resolveDataRoot(),
  projectRoot,
  runId,
  seatId,
  nativeRequestId,
  message = "",
  action = "reply",
  responder = "coordinator",
  env = process.env,
  inProcessMcp = null,
}) {
  let store;
  try {
    store = new RunLedgerStore({ stateRoot, dataRoot, projectRoot, runId });
  } catch (err) {
    return { status: "REFUSED", code: err.code ?? "INVALID_NAME_COMPONENT", cliExit: 4, reason: err.message };
  }
  let ledger = store.load();
  if (!ledger) {
    return { status: "BLOCKED", code: "TARGET_NOT_FOUND", cliExit: 4, reason: `Run "${runId}" not found` };
  }
  const seat = ledger.seats[seatId];
  if (!seat || seat.status !== "awaiting_input" || !seat.pendingRequest || seat.pendingRequest.nativeRequestId !== nativeRequestId) {
    return { status: "BLOCKED", code: "UNCORRELATED_WAIT", cliExit: 3, runId, reason: `No matching awaiting_input request "${nativeRequestId}" on seat "${seatId}"` };
  }
  if (seat.pendingRequest.permittedResponder === "human_only" && responder !== "human") {
    const allowed = seat.pendingRequest.allowedCoordinatorActions ?? [];
    if (!allowed.includes(action)) {
      return { status: "BLOCKED", code: "HUMAN_RESPONSE_REQUIRED", cliExit: 12, runId, reason: "Pending request requires human responder" };
    }
  }
  const effectiveRoot = ledger.pinnedDomain?.bundleRoot ?? repoRoot;
  const adapter = await loadAdapter(effectiveRoot, ledger.pinnedDomain.adapterId);
  const journal = new HostOperationJournal({ stateRoot, scopeKind: "run", scopeId: runId });
  const hostPort = createJournaledHostPort({ journal, projectRoot, hostProcessEnv: adapter.manifest.hostProcessEnv ?? [], sourceEnv: env, inProcessMcp });

  let newDeliveryId = null;
  if (typeof adapter.driver.respondToRequest === "function") {
    try {
      const resp = await adapter.driver.respondToRequest({
        seatId,
        threadId: seat.threadId,
        agentId: seat.taskId,
        nativeRequestId,
        message,
        action,
        responder,
        hostPort,
      });
      if (resp?.ok === false) {
        return { status: "BLOCKED", code: resp.code ?? "HUMAN_RESPONSE_REQUIRED", cliExit: resp.code === "HUMAN_RESPONSE_REQUIRED" ? 12 : 3, runId, reason: resp.reason };
      }
      newDeliveryId = resp?.newDeliveryId ?? null;
    } catch (err) {
      if (err instanceof HostCallPendingError) return { ...err.relay, runId };
      return { status: "BLOCKED", code: err.code ?? "HOST_UNAVAILABLE", cliExit: 3, runId, reason: err.message };
    }
  }
  ledger = reducePhase(ledger, {
    type: "HOST_REQUEST_ANSWERED",
    seatId,
    ownerRunId: runId,
    nativeRequestId,
    responder,
    action,
    newDeliveryId,
  }).nextState;
  store.saveAtomic(ledger);
  return { status: "ANSWERED", cliExit: 0, runId, seatId, nativeRequestId, newDeliveryId, ledger };
}
