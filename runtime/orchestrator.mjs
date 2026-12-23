import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";

import { verifyImmutableBundle } from "../distribution/bundle.mjs";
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
  if (verdict === "CANCELLED" || verdict === "FAILED") return 1;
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
  // shared/readonly_guard.py verify uses --snapshot (R2-06 / Astra #4)
  const args =
    action === "snapshot"
      ? [guard, "snapshot", "--repo", projectRoot, "--out", snapshotFile]
      : [guard, "verify", "--repo", projectRoot, "--snapshot", snapshotFile];
  const res = spawnSync("python3", args, { encoding: "utf8" });
  if (res.status === 0) return { ok: true, violations: [] };
  return { ok: false, violations: [res.stdout.trim() || res.stderr.trim() || `readonly_guard exit ${res.status}`] };
}

function detectGitBranchAndHead(projectRoot) {
  let branchRef = null;
  let headSha = null;
  try {
    branchRef = execFileSync("git", ["symbolic-ref", "HEAD"], {
      cwd: projectRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    branchRef = null;
  }
  try {
    headSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: projectRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    headSha = null;
  }
  return { branchRef, headSha };
}

async function executeReducerEffects({ effects = [], adapter, hostPort, projectRoot }) {
  for (const eff of effects) {
    if ((eff.type === "CANCEL_SEAT" || eff.type === "CANCEL_ORPHAN_SEAT") && eff.taskId) {
      if (typeof adapter?.driver?.cancelSeat === "function") {
        await adapter.driver.cancelSeat({ taskId: eff.taskId, workspaceRoot: projectRoot, hostPort });
      }
    }
  }
}

function finalizeAuditIfAwaiting({ repoRoot, projectRoot, ledgerStore, ledger }) {
  if (ledger.phaseStatus !== "awaiting_audit") return ledger;
  if (!ledger.auditBaselinePath || !fs.existsSync(ledger.auditBaselinePath)) {
    ledger = reducePhase(ledger, {
      type: "AUDIT_GUARD_RESULT",
      clean: false,
      violations: ["Missing pre-launch readonly_guard baseline snapshot"],
    }).nextState;
    ledgerStore.saveAtomic(ledger);
    return ledger;
  }
  const verify = runReadonlyGuard(repoRoot, "verify", projectRoot, ledger.auditBaselinePath);
  ledger = reducePhase(ledger, {
    type: "AUDIT_GUARD_RESULT",
    clean: verify.ok,
    violations: verify.violations,
  }).nextState;
  ledgerStore.saveAtomic(ledger);
  return ledger;
}

async function launchSeatWindow({
  projectRoot,
  ledgerStore,
  ledger,
  adapter,
  hostPort,
  phaseSpec,
  opSpec,
  windowSeatIds,
  windowIndex,
  requestedAuthority,
  independentPlacement,
  confinementRequired,
}) {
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
      window: windowIndex,
      ordinal: 0,
    });

  if (!ledger.activeWindowEffectKey) {
    const requestDigest = digestRequest({ runId: ledger.runId, phaseId: phaseSpec.phaseId, seatIds: windowSeatIds, windowIndex });
    const step = reducePhase(ledger, {
      type: "GROUP_LAUNCH_INTENT",
      effectKey,
      requestDigest,
      seatIds: windowSeatIds,
    });
    ledger = step.nextState;
    ledger.activeWindowSeatIds = windowSeatIds;
    ledger.activeWindowEffectKey = effectKey;
    ledgerStore.saveAtomic(ledger);
    await executeReducerEffects({ effects: step.effects, adapter, hostPort, projectRoot });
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
    placement: opSpec.placement,
    requestedAuthority,
    authorization: phaseSpec.authorization ?? null,
    worktree: phaseSpec.worktree ?? projectRoot,
    workspaceRoot: projectRoot,
    workspaceId: ledger.preparedWorkspaceId ?? null,
    workspacePath: ledger.preparedWorkspacePath ?? null,
    runStorageDir: ledgerStore.runDir,
    hostPort,
  });

  // Honor driver BLOCKED refusals AND persist ALL remaining open seats as blocked so dispatch status never shows phantom RUNNING (C15 / R2-18)
  if (launchRes?.status === "BLOCKED") {
    ledger = persistBlockedPhase({
      ledger,
      ledgerStore,
      reason: launchRes.code ?? launchRes.reason ?? "launch_blocked",
      neverLaunched: !ledger.launched,
    });
    return {
      blocked: true,
      result: {
        status: "BLOCKED",
        code: launchRes.code ?? "HOST_UNAVAILABLE",
        cliExit: 3,
        runId: ledger.runId,
        reason: launchRes.reason,
        ledger,
      },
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
      const step = reducePhase(ledger, {
        type: "SEAT_ADMISSION_FAILED",
        seatId: adm.seatId,
        reason: adm.code ?? adm.reason ?? "admission_blocked",
      });
      ledger = step.nextState;
      await executeReducerEffects({ effects: step.effects, adapter, hostPort, projectRoot });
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
      // Cancel newly-created orphaned worker that failed post-launch admission check, NEVER a deduplicated pre-existing task (N4 / R2-19)
      if (adm.taskId && adm.deduplicated !== true && typeof adapter.driver.cancelSeat === "function") {
        try {
          await adapter.driver.cancelSeat({ taskId: adm.taskId, attempt: "orphan", workspaceRoot: projectRoot, hostPort });
        } catch (err) {
          if (err instanceof HostCallPendingError) throw err;
        }
      }
      const step = reducePhase(ledger, {
        type: "SEAT_ADMISSION_FAILED",
        seatId: adm.seatId,
        reason: check.ok ? adm.reason : check.errors.join("; "),
      });
      ledger = step.nextState;
      await executeReducerEffects({ effects: step.effects, adapter, hostPort, projectRoot });
    } else {
      const step = reducePhase(ledger, {
        type: "SEAT_ADMITTED",
        effectKey,
        seatId: adm.seatId,
        attemptId: ledger.seats[adm.seatId]?.attemptId ?? 1,
        taskId: adm.taskId,
        sessionId: adm.sessionId ?? null,
        threadId: adm.threadId ?? null,
        deliveryId: adm.deliveryId ?? null,
        effectiveAuthority: adm.effectiveAuthority ?? null,
        effectivePlacement: adm.effectivePlacement ?? null,
      });
      ledger = step.nextState;
      await executeReducerEffects({ effects: step.effects, adapter, hostPort, projectRoot });

      // Propagate correlated pending requests surfaced on admission (e.g. T3 exit-2 already proved native run correlation, R2-16)
      for (const req of adm.pendingRequests ?? []) {
        const reqStep = reducePhase(ledger, {
          type: "HOST_REQUEST_OPENED",
          seatId: adm.seatId,
          attemptId: ledger.seats[adm.seatId]?.attemptId ?? 1,
          taskId: adm.taskId,
          request: {
            nativeRequestId: req.requestId ?? req.nativeRequestId ?? `req-${adm.taskId}`,
            ownerRunId: ledger.runId,
            ownerSeatId: adm.seatId,
            nativeOwnerRunId: req.ownerRunId ?? adm.taskId,
            kind: req.kind ?? "approval",
            prompt: req.prompt ?? "",
            permittedResponder: req.permittedResponder ?? "human_only",
            allowedCoordinatorActions: req.allowedCoordinatorActions ?? [],
          },
        });
        ledger = reqStep.nextState;
      }
    }
  }

  const admittedInWindow = Object.values(ledger.seats).filter(
    (s) => windowSeatIds.includes(s.seatId) && (s.status === "running" || s.status === "awaiting_input")
  ).length;
  ledger.activeWindowSeatIds = null;
  ledger.activeWindowEffectKey = null;
  ledger.launchWindowIndex = (ledger.launchWindowIndex ?? 0) + 1;
  ledgerStore.saveAtomic(ledger);
  return { blocked: false, ledger, effectKey, admittedInWindow };
}

function persistBlockedPhase({ ledger, ledgerStore, reason, neverLaunched = true }) {
  for (const seat of Object.values(ledger.seats ?? {})) {
    if (seat.status === "planned" || seat.status === "queued" || seat.status === "launching") {
      ledger = reducePhase(ledger, {
        type: "SEAT_ADMISSION_FAILED",
        seatId: seat.seatId,
        reason: reason ?? "phase_blocked",
      }).nextState;
    }
  }
  // If ZERO workers were ever launched, a read_only_audited op has no pending post-worker audit -> settle BLOCKED immediately (R2-18)
  if (neverLaunched && ledger.phaseStatus === "awaiting_audit") {
    ledger.phaseStatus = "settled";
    ledger.overallVerdict = "BLOCKED";
  }
  ledger.activeWindowSeatIds = null;
  ledger.activeWindowEffectKey = null;
  ledgerStore.saveAtomic(ledger);
  return ledger;
}

async function advancePhaseExecution({
  repoRoot,
  projectRoot,
  ledgerStore,
  ledger,
  adapter,
  hostPort,
  phaseSpec,
}) {
  const contract = loadOperationsContract(repoRoot);
  const opSpec = Object.hasOwn(contract.operations, phaseSpec.operationId)
    ? contract.operations[phaseSpec.operationId]
    : null;
  if (!opSpec) {
    ledger = persistBlockedPhase({ ledger, ledgerStore, reason: "GATE_UNSATISFIED" });
    return { status: "BLOCKED", code: "GATE_UNSATISFIED", cliExit: 3, runId: ledger.runId, reasons: [`Unknown operationId: ${phaseSpec.operationId}`], ledger };
  }

  // Contract placement & authority are authoritative — NEVER let phaseSpec weaken them (R2-05 / Opus F6)
  if (phaseSpec.placement && phaseSpec.placement !== opSpec.placement) {
    ledger = persistBlockedPhase({ ledger, ledgerStore, reason: "GATE_UNSATISFIED" });
    return {
      status: "BLOCKED",
      code: "GATE_UNSATISFIED",
      cliExit: 3,
      runId: ledger.runId,
      reasons: [`phaseSpec.placement "${phaseSpec.placement}" conflicts with contract "${opSpec.placement}" for ${phaseSpec.operationId}`],
      ledger,
    };
  }
  if (phaseSpec.requestedAuthority && phaseSpec.requestedAuthority !== opSpec.authority) {
    ledger = persistBlockedPhase({ ledger, ledgerStore, reason: "GATE_UNSATISFIED" });
    return {
      status: "BLOCKED",
      code: "GATE_UNSATISFIED",
      cliExit: 3,
      runId: ledger.runId,
      reasons: [`phaseSpec.requestedAuthority "${phaseSpec.requestedAuthority}" conflicts with contract "${opSpec.authority}" for ${phaseSpec.operationId}`],
      ledger,
    };
  }

  const auditRequired = opSpec.authority === "read_only_audited" || Boolean(phaseSpec.auditRequired);
  const independentPlacement = opSpec.placement !== "shared";
  const confinementRequired = opSpec.placement === "independent_confined" || opSpec.placement === "blinded_sanitized";
  const requestedAuthority = opSpec.authority;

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
      ledger = persistBlockedPhase({ ledger, ledgerStore, reason: gate.code ?? "GATE_UNSATISFIED" });
      return { status: "BLOCKED", code: gate.code, cliExit: 3, runId: ledger.runId, reasons: gate.reasons, disclosures: gate.disclosures, ledger };
    }

    // Fail closed BEFORE launching any worker if read_only_audited baseline snapshot fails (R2-06 / Astra #4 / Opus F9)
    if (auditRequired && !ledger.auditBaselinePath) {
      const snapFile = path.join(ledgerStore.runDir, "readonly-baseline.json");
      const snapRes = runReadonlyGuard(repoRoot, "snapshot", projectRoot, snapFile);
      if (!snapRes.ok) {
        ledger = persistBlockedPhase({ ledger, ledgerStore, reason: "READONLY_AUDIT_UNAVAILABLE" });
        return {
          status: "BLOCKED",
          code: "READONLY_AUDIT_UNAVAILABLE",
          cliExit: 3,
          runId: ledger.runId,
          reasons: [`Pre-launch readonly_guard snapshot failed: ${snapRes.violations.join("; ")}`],
          ledger,
        };
      }
      ledger.auditBaselinePath = snapFile;
      ledgerStore.saveAtomic(ledger);
    }

    // Prepare source/workspace when sourceExpected is provided OR driver requires prepared workspace for independent placement (R2-17)
    const needsPrep =
      typeof adapter.driver.prepareSource === "function" &&
      !ledger.preparedSourceDone &&
      (Boolean(phaseSpec.sourceExpected) || (independentPlacement && adapter.driver.requiresPreparedWorkspace === true));
    if (needsPrep) {
      const gitMeta = detectGitBranchAndHead(projectRoot);
      const srcReceipt = await adapter.driver.prepareSource({
        workspaceRoot: projectRoot,
        branchRef: phaseSpec.sourceExpected?.branchRef ?? phaseSpec.branchRef ?? gitMeta.branchRef,
        expectedHeadSha: phaseSpec.sourceExpected?.headSha ?? gitMeta.headSha,
        hostPort,
      });
      if (srcReceipt?.ok === false) {
        ledger = persistBlockedPhase({ ledger, ledgerStore, reason: srcReceipt.code ?? "SOURCE_DIGEST_MISMATCH" });
        return {
          status: "BLOCKED",
          code: srcReceipt.code ?? "SOURCE_DIGEST_MISMATCH",
          cliExit: 3,
          runId: ledger.runId,
          reason: srcReceipt.reason ?? "prepareSource failed",
          ledger,
        };
      }
      if (phaseSpec.sourceExpected) {
        const srcCheck = verifySourceReceipt(phaseSpec.sourceExpected, srcReceipt);
        if (!srcCheck.ok) {
          ledger = persistBlockedPhase({ ledger, ledgerStore, reason: srcCheck.code ?? "SOURCE_DIGEST_MISMATCH" });
          return { status: "BLOCKED", code: srcCheck.code, cliExit: 3, runId: ledger.runId, errors: srcCheck.errors, ledger };
        }
      }
      ledger.preparedWorkspaceId = srcReceipt?.workspaceId ?? null;
      ledger.preparedWorkspacePath = srcReceipt?.workingDirectory ?? null;
      ledger.preparedSourceDone = true;
      ledgerStore.saveAtomic(ledger);
    }

    const maxWindow = ledger.maxConcurrent ?? phaseSpec.seats?.length ?? 8;
    const windowSeatIds =
      Array.isArray(ledger.activeWindowSeatIds) && ledger.activeWindowSeatIds.length > 0
        ? ledger.activeWindowSeatIds
        : selectNextLaunchWindow(ledger, maxWindow);

    const persistedIntentKeys = Object.keys(ledger.pendingEffects ?? {});
    let lastEffectKey =
      ledger.lastGroupEffectKey ??
      ledger.activeWindowEffectKey ??
      (persistedIntentKeys.length > 0 ? persistedIntentKeys[persistedIntentKeys.length - 1] : null) ??
      `${ledger.runId}-w0`;
    let windowAdmittedCount = 0;
    if (!ledger.groupLaunched) {
      const launched = await launchSeatWindow({
        projectRoot,
        ledgerStore,
        ledger,
        adapter,
        hostPort,
        phaseSpec,
        opSpec,
        windowSeatIds,
        windowIndex: ledger.launchWindowIndex ?? 0,
        requestedAuthority,
        independentPlacement,
        confinementRequired,
      });
      if (launched.blocked) return launched.result;
      ledger = launched.ledger;
      lastEffectKey = launched.effectKey;
      windowAdmittedCount = launched.admittedInWindow;
      ledger.lastGroupEffectKey = lastEffectKey;
      ledger.lastBatchExpectedCount = windowAdmittedCount;
      ledger.groupLaunched = true;
      ledgerStore.saveAtomic(ledger);
    }

    if (typeof adapter.driver.sealPhase === "function" && !ledger.sealed) {
      const expectedCount =
        typeof ledger.lastBatchExpectedCount === "number"
          ? ledger.lastBatchExpectedCount
          : Object.values(ledger.seats).filter((s) => s.status === "running" || s.status === "awaiting_input").length;
      const sealAttempt = ledger.sealAttempt ?? 1;
      const sealRes = await adapter.driver.sealPhase({
        batchId: ledger.batchId,
        phaseId: phaseSpec.phaseId,
        expectedCount,
        idempotencyKey: `${lastEffectKey}-seal`,
        attempt: sealAttempt,
        hostPort,
      });
      if (sealRes?.ok === false) {
        ledger.lastSealRefusedAttempt = sealAttempt;
        ledgerStore.saveAtomic(ledger);
        return {
          status: "BLOCKED",
          code: sealRes.code ?? "HOST_UNAVAILABLE",
          cliExit: 3,
          runId: ledger.runId,
          reason: sealRes.reason ?? "sealPhase rejected by host",
          ledger,
        };
      }
      ledger.lastSealRefusedAttempt = null;
      const step = reducePhase(ledger, {
        type: "PHASE_SEALED",
        wakeStatus: sealRes?.wakeStatus ?? "armed",
        deliveryRef: sealRes?.deliveryRef ?? null,
      });
      ledger = step.nextState;
      ledgerStore.saveAtomic(ledger);
    }
    ledger.launched = true;
    ledgerStore.saveAtomic(ledger);
  }

  ledger = finalizeAuditIfAwaiting({ repoRoot, projectRoot, ledgerStore, ledger });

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
  const absProject = path.resolve(projectRoot);
  const resolved = resolveActiveAde({
    repoRoot,
    explicitAdapter,
    explicitRoute,
    env,
    mcpInventory,
    projectRoot: absProject,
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
    projectIdentity: absProject,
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
    ledgerStore = new RunLedgerStore({ stateRoot, dataRoot, projectRoot: absProject, runId });
  } catch (err) {
    return {
      status: err.code === "INVALID_NAME_COMPONENT" ? "REFUSED" : "BLOCKED",
      code: err.code ?? "DURABLE_STORE_UNAVAILABLE",
      cliExit: err.code === "INVALID_NAME_COMPONENT" ? 4 : 3,
      reason: err.message,
    };
  }

  let adapter;
  try {
    adapter = await loadAdapter(repoRoot, resolved.adapterId, { requireBundleManifest: Boolean(bundleMeta) });
  } catch (err) {
    return { status: "REFUSED", code: err.code ?? "ADAPTER_NOT_FOUND", cliExit: err.code === "USER_EDITED_TARGET" ? 4 : 3, reason: err.message };
  }

  const effectiveMaxConcurrent =
    phaseSpec.maxConcurrent ?? adapter.manifest.extensions?.maxConcurrentWindow ?? null;

  let ledger =
    ledgerStore.load() ??
    createInitialPhaseLedger({
      runId,
      phaseId: phaseSpec.phaseId,
      operationId: phaseSpec.operationId,
      joinPolicy: phaseSpec.joinPolicy ?? "all",
      milestoneCount: phaseSpec.milestoneCount ?? null,
      milestoneRatio: phaseSpec.milestoneRatio ?? null,
      maxConcurrent: effectiveMaxConcurrent,
      auditRequired: opSpec.authority === "read_only_audited" || Boolean(phaseSpec.auditRequired),
      pinnedDomain,
      seats: phaseSpec.seats ?? [],
    });
  ledger.phaseSpec = phaseSpec;
  ledgerStore.saveAtomic(ledger);

  const hostPort = createJournaledHostPort({
    journal,
    projectRoot: absProject,
    hostProcessEnv: adapter.manifest.hostProcessEnv ?? [],
    sourceEnv: env,
    inProcessMcp,
  });

  try {
    return await advancePhaseExecution({
      repoRoot,
      projectRoot: absProject,
      ledgerStore,
      ledger,
      adapter,
      hostPort,
      phaseSpec,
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
    store = new RunLedgerStore({ stateRoot, dataRoot, projectRoot: path.resolve(projectRoot), runId });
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
  const absProject = path.resolve(projectRoot);
  let store;
  try {
    store = new RunLedgerStore({ stateRoot, dataRoot, projectRoot: absProject, runId });
  } catch (err) {
    return { status: "REFUSED", code: err.code ?? "INVALID_NAME_COMPONENT", cliExit: 4, reason: err.message };
  }
  let ledger = store.load();
  if (!ledger) {
    return { status: "BLOCKED", code: "TARGET_NOT_FOUND", cliExit: 4, reason: `Run "${runId}" not found` };
  }

  // Verify pinned bundle integrity AND CLI executable presence before resuming (C06 / R2-11 / Astra #14)
  if (ledger.pinnedDomain?.bundleRoot) {
    const bRoot = ledger.pinnedDomain.bundleRoot;
    const cliBin = path.join(bRoot, "bin", "renacimiento.mjs");
    if (!fs.existsSync(bRoot) || !fs.existsSync(cliBin)) {
      return {
        status: "BLOCKED",
        code: "BUNDLE_PIN_UNAVAILABLE",
        cliExit: 3,
        runId,
        reason: `Pinned bundle or CLI missing at ${bRoot}`,
      };
    }
    const bCheck = verifyImmutableBundle(bRoot);
    if (!bCheck.ok) {
      return {
        status: "BLOCKED",
        code: "BUNDLE_PIN_UNAVAILABLE",
        cliExit: 3,
        runId,
        reason: `Pinned bundle integrity failed at ${bRoot}: ${bCheck.reason}`,
      };
    }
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
  } else {
    if (ledger.launched) {
      // Advance read probe generation ONLY on a fresh post-launch resume turn (R2-14)
      journal.advanceReadProbeGeneration();
    }
    // Only bump sealAttempt on a fresh resume AFTER a confirmed prior seal refusal (Opus R4-2 / Astra #5)
    if (ledger.lastSealRefusedAttempt && ledger.lastSealRefusedAttempt === (ledger.sealAttempt ?? 1)) {
      ledger.sealAttempt = (ledger.sealAttempt ?? 1) + 1;
      store.saveAtomic(ledger);
    }
  }

  const effectiveRepoRoot = ledger.pinnedDomain?.bundleRoot ?? repoRoot ?? ledger.pinnedDomain?.canonicalCoreRoot;
  if (!effectiveRepoRoot || !fs.existsSync(effectiveRepoRoot)) {
    return { status: "BLOCKED", code: "BUNDLE_PIN_UNAVAILABLE", cliExit: 3, runId, reason: "Canonical core root unavailable" };
  }

  let adapter;
  try {
    adapter = await loadAdapter(effectiveRepoRoot, ledger.pinnedDomain.adapterId, {
      requireBundleManifest: Boolean(ledger.pinnedDomain?.bundleRoot),
    });
  } catch (err) {
    return {
      status: "BLOCKED",
      code: err.code === "USER_EDITED_TARGET" ? "BUNDLE_PIN_UNAVAILABLE" : err.code ?? "ADAPTER_NOT_FOUND",
      cliExit: 3,
      runId,
      reason: err.message,
    };
  }

  const hostPort = createJournaledHostPort({
    journal,
    projectRoot: absProject,
    hostProcessEnv: adapter.manifest.hostProcessEnv ?? [],
    sourceEnv: env,
    inProcessMcp,
  });

  // If initial launch phase is still mid-continuation (exit-10 step), continue advancing it (C14)
  if (!ledger.launched && ledger.phaseSpec) {
    try {
      const res = await advancePhaseExecution({
        repoRoot: effectiveRepoRoot,
        projectRoot: absProject,
        ledgerStore: store,
        ledger,
        adapter,
        hostPort,
        phaseSpec: ledger.phaseSpec,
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

  // Reconcile launched run via driver.reconcile (skip reconcile when resuming an in-flight overflow launch/seal step, R2-14 / R2-15 / N3)
  const midOverflowContinuation =
    relayResults !== null &&
    ((Array.isArray(ledger.activeWindowSeatIds) && ledger.activeWindowSeatIds.length > 0) || Boolean(ledger.pendingOverflowSeal));
  if (wakePayload !== null || ledger.phaseStatus === "open" || ledger.phaseStatus === "draining") {
    try {
      if (!midOverflowContinuation && typeof adapter.driver.reconcile === "function") {
        const activeSeats = Object.values(ledger.seats).filter(
          (s) => s.taskId && (s.status === "running" || s.status === "awaiting_input")
        );
        const taskIds = activeSeats.map((s) => s.taskId);
        if (taskIds.length > 0) {
          const events = await adapter.driver.reconcile({ taskIds, hostPort });
          for (const ev of events ?? []) {
            const seatByTask = ev.taskId ? Object.values(ledger.seats).find((s) => s.taskId && s.taskId === ev.taskId) : null;
            const seatById = ev.seatId !== undefined && ev.seatId !== null ? ledger.seats[ev.seatId] : null;
            // Reject conflicting outer seat_id vs task_id routing (D)
            if (ev.seatId !== undefined && ev.seatId !== null && seatByTask && ev.seatId !== seatByTask.seatId) {
              ledger.lateObservations.push({
                type: "SEAT_OBSERVED",
                seatId: seatByTask.seatId,
                reportedSeatId: ev.seatId,
                taskId: ev.taskId,
                reason: "outer_seat_task_mismatch",
              });
              continue;
            }
            const seat = seatByTask ?? seatById ?? null;
            if (!seat) continue;

            let step = null;
            if (ev.pendingRequest) {
              // Enforce taskId + current deliveryId on host waits so replayed stale deliveryId or bare seat_id wait cannot reopen closed waits (E)
              if (seat.taskId && ev.taskId !== seat.taskId) {
                ledger.lateObservations.push({ type: "HOST_REQUEST_OPENED", seatId: seat.seatId, taskId: ev.taskId ?? null, reason: "wait_task_mismatch" });
                continue;
              }
              if (seat.activeDeliveryId && ev.deliveryId !== seat.activeDeliveryId) {
                ledger.lateObservations.push({ type: "HOST_REQUEST_OPENED", seatId: seat.seatId, deliveryId: ev.deliveryId ?? null, reason: "stale_wait_delivery_id" });
                continue;
              }
              // Bind ownerRunId/ownerSeatId defaults when omitted by plain host wait payloads; preserve explicit mismatches (R2-14)
              const normReq = {
                ...ev.pendingRequest,
                ownerRunId: ev.pendingRequest.ownerRunId ?? ledger.runId,
                ownerSeatId: ev.pendingRequest.ownerSeatId ?? seat.seatId,
              };
              step = reducePhase(ledger, {
                type: "HOST_REQUEST_OPENED",
                seatId: seat.seatId,
                attemptId: seat.attemptId,
                taskId: ev.taskId ?? null,
                request: normReq,
              });
            } else if (ev.report && typeof ev.report === "object") {
              // Reject mismatched report.seatId (including empty string "") and never fabricate missing taskId/deliveryId (D / N3)
              if (ev.report.seatId !== undefined && ev.report.seatId !== null && ev.report.seatId !== seat.seatId) {
                ledger.lateObservations.push({
                  type: "SEAT_REPORT",
                  seatId: seat.seatId,
                  reportedSeatId: ev.report.seatId,
                  taskId: ev.taskId ?? null,
                  reason: "report_seat_mismatch",
                });
                continue;
              }
              step = reducePhase(ledger, {
                type: "SEAT_REPORT",
                seatId: seat.seatId,
                attemptId: ev.report.attemptId ?? seat.attemptId,
                taskId: ev.taskId ?? null,
                deliveryId: ev.deliveryId ?? null,
                reportKey: ev.report.reportKey ?? `${seat.seatId}-${seat.attemptId}`,
                transportStatus: ev.report.transportStatus ?? (ev.report.verdict === "BLOCKED" ? "blocked" : "agreed"),
                verdict: ev.report.verdict,
                evidence: ev.report.evidence,
              });
            } else if (ev.rawOutput) {
              const parsed = parseWorkerReport(ev.rawOutput, { seatId: seat.seatId, attemptId: seat.attemptId });
              if (parsed.ok) {
                if (parsed.report.seatId && parsed.report.seatId !== seat.seatId) {
                  ledger.lateObservations.push({
                    type: "SEAT_REPORT",
                    seatId: seat.seatId,
                    reportedSeatId: parsed.report.seatId,
                    taskId: ev.taskId ?? null,
                    reason: "report_seat_mismatch",
                  });
                  continue;
                }
                step = reducePhase(ledger, {
                  type: "SEAT_REPORT",
                  seatId: seat.seatId,
                  attemptId: parsed.report.attemptId,
                  taskId: ev.taskId ?? null,
                  deliveryId: ev.deliveryId ?? null,
                  reportKey: `${seat.seatId}-${parsed.report.attemptId}`,
                  transportStatus: parsed.report.verdict === "BLOCKED" ? "blocked" : "agreed",
                  verdict: parsed.report.verdict,
                  evidence: parsed.report.evidence,
                });
              } else {
                step = reducePhase(ledger, {
                  type: "SEAT_OBSERVED",
                  seatId: seat.seatId,
                  attemptId: seat.attemptId,
                  taskId: ev.taskId ?? null,
                  deliveryId: ev.deliveryId ?? null,
                  nativeStatus: ev.nativeStatus ?? "done",
                });
              }
            } else {
              step = reducePhase(ledger, {
                ...ev,
                seatId: seat.seatId,
                attemptId: ev.attemptId ?? seat.attemptId,
                taskId: ev.taskId ?? null,
                deliveryId: ev.deliveryId ?? null,
              });
            }
            if (step) {
              ledger = step.nextState;
              await executeReducerEffects({ effects: step.effects, adapter, hostPort, projectRoot: absProject });
            }
          }
          store.saveAtomic(ledger);
        }
      }

      // Refill queued overflow seats when concurrency slots free up; seal ONLY this batch's admitted count & honor seal rejection (F / Opus-F1)
      if (ledger.phaseStatus === "open" && ledger.phaseSpec) {
        if (ledger.pendingOverflowSeal && typeof adapter.driver.sealPhase === "function" && !ledger.sealed) {
          const sealEffectKey = typeof ledger.pendingOverflowSeal === "string" ? ledger.pendingOverflowSeal : ledger.pendingOverflowSeal.effectKey;
          const expectedCount =
            typeof ledger.pendingOverflowSeal === "object" && typeof ledger.pendingOverflowSeal.expectedCount === "number"
              ? ledger.pendingOverflowSeal.expectedCount
              : 1;
          const sealAttempt = ledger.sealAttempt ?? 1;
          const sealRes = await adapter.driver.sealPhase({
            batchId: ledger.batchId,
            phaseId: ledger.phaseSpec.phaseId,
            expectedCount,
            idempotencyKey: `${sealEffectKey}-seal`,
            attempt: sealAttempt,
            hostPort,
          });
          if (sealRes?.ok === false) {
            ledger.lastSealRefusedAttempt = sealAttempt;
            store.saveAtomic(ledger);
            return {
              status: "BLOCKED",
              code: sealRes.code ?? "HOST_UNAVAILABLE",
              cliExit: 3,
              runId,
              reason: sealRes.reason ?? "Overflow batch_seal rejected by host",
              ledger,
            };
          }
          ledger.lastSealRefusedAttempt = null;
          ledger = reducePhase(ledger, {
            type: "PHASE_SEALED",
            wakeStatus: sealRes?.wakeStatus ?? "armed",
            deliveryRef: sealRes?.deliveryRef ?? null,
          }).nextState;
          ledger.pendingOverflowSeal = null;
          store.saveAtomic(ledger);
        } else {
          const activeCount = Object.values(ledger.seats).filter(
            (s) => s.status === "launching" || s.status === "running" || s.status === "awaiting_input"
          ).length;
          const maxConcurrent = ledger.maxConcurrent ?? Object.keys(ledger.seats).length;
          const openSlots = Math.max(0, maxConcurrent - activeCount);
          const queuedNext =
            Array.isArray(ledger.activeWindowSeatIds) && ledger.activeWindowSeatIds.length > 0
              ? ledger.activeWindowSeatIds
              : openSlots > 0
                ? selectNextLaunchWindow(ledger, openSlots)
                : [];
          if (queuedNext.length > 0) {
            const contract = loadOperationsContract(effectiveRepoRoot);
            const opSpec = contract.operations[ledger.phaseSpec.operationId];
            if (opSpec) {
              // Never delegate overflow seats into an already-sealed Octopus batch (R2-15)
              if (ledger.sealed && typeof adapter.driver.openPhase === "function") {
                ledger.phaseOpened = false;
                ledger.batchId = null;
                ledger.sealed = false;
                store.saveAtomic(ledger);
              }
              const launched = await launchSeatWindow({
                projectRoot: absProject,
                ledgerStore: store,
                ledger,
                adapter,
                hostPort,
                phaseSpec: ledger.phaseSpec,
                opSpec,
                windowSeatIds: queuedNext,
                windowIndex: ledger.launchWindowIndex ?? 1,
                requestedAuthority: opSpec.authority,
                independentPlacement: opSpec.placement !== "shared",
                confinementRequired: opSpec.placement === "independent_confined" || opSpec.placement === "blinded_sanitized",
              });
              if (launched.blocked) return launched.result;
              ledger = launched.ledger;
              if (typeof adapter.driver.sealPhase === "function" && !ledger.sealed) {
                ledger.pendingOverflowSeal = { effectKey: launched.effectKey, expectedCount: launched.admittedInWindow };
                ledger.sealAttempt = 1;
                ledger.lastSealRefusedAttempt = null;
                store.saveAtomic(ledger);
                const sealRes = await adapter.driver.sealPhase({
                  batchId: ledger.batchId,
                  phaseId: ledger.phaseSpec.phaseId,
                  expectedCount: launched.admittedInWindow,
                  idempotencyKey: `${launched.effectKey}-seal`,
                  attempt: ledger.sealAttempt,
                  hostPort,
                });
                if (sealRes?.ok === false) {
                  ledger.lastSealRefusedAttempt = ledger.sealAttempt;
                  store.saveAtomic(ledger);
                  return {
                    status: "BLOCKED",
                    code: sealRes.code ?? "HOST_UNAVAILABLE",
                    cliExit: 3,
                    runId,
                    reason: sealRes.reason ?? "Overflow batch_seal rejected by host",
                    ledger,
                  };
                }
                ledger.lastSealRefusedAttempt = null;
                ledger = reducePhase(ledger, {
                  type: "PHASE_SEALED",
                  wakeStatus: sealRes?.wakeStatus ?? "armed",
                  deliveryRef: sealRes?.deliveryRef ?? null,
                }).nextState;
                ledger.pendingOverflowSeal = null;
                store.saveAtomic(ledger);
              }
            }
          }
        }
      }
    } catch (err) {
      if (err instanceof HostCallPendingError) {
        return { ...err.relay, runId };
      }
      return { status: "BLOCKED", code: err.code ?? "HOST_UNAVAILABLE", cliExit: 3, runId, reason: err.message };
    }
  }

  // Always run post-quiescence readonly audit when awaiting_audit (R2-06 / Astra #4 / Opus F9)
  ledger = finalizeAuditIfAwaiting({ repoRoot: effectiveRepoRoot, projectRoot: absProject, ledgerStore: store, ledger });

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
  relayResults = null,
  env = process.env,
  inProcessMcp = null,
}) {
  const absProject = path.resolve(projectRoot);
  let store;
  try {
    store = new RunLedgerStore({ stateRoot, dataRoot, projectRoot: absProject, runId });
  } catch (err) {
    return { status: "REFUSED", code: err.code ?? "INVALID_NAME_COMPONENT", cliExit: 4, reason: err.message };
  }
  let ledger = store.load();
  if (!ledger) {
    return { status: "BLOCKED", code: "TARGET_NOT_FOUND", cliExit: 4, reason: `Run "${runId}" not found` };
  }
  const effectiveRoot = ledger.pinnedDomain?.bundleRoot ?? repoRoot;
  const adapter = await loadAdapter(effectiveRoot, ledger.pinnedDomain.adapterId, {
    requireBundleManifest: Boolean(ledger.pinnedDomain?.bundleRoot),
  });
  const journal = new HostOperationJournal({ stateRoot, scopeKind: "run", scopeId: runId });
  if (relayResults !== null) {
    const ing = journal.ingestRelayResults(relayResults);
    if (!ing.ok) return { status: "BLOCKED", ...ing, runId };
  } else {
    // Advance cancelAttempt on a fresh cancel call so a prior transient failure (e.g. Orca worker-stop exit 1) is NOT replayed forever (Opus-N2)
    ledger.cancelAttempt = (ledger.cancelAttempt ?? 0) + 1;
    store.saveAtomic(ledger);
  }
  const cancelAttempt = ledger.cancelAttempt ?? 1;
  const hostPort = createJournaledHostPort({
    journal,
    projectRoot: absProject,
    hostProcessEnv: adapter.manifest.hostProcessEnv ?? [],
    sourceEnv: env,
    inProcessMcp,
  });

  // Require real host cancellation for any running seat with a taskId — NEVER fake success (R2-13 / Astra #5 / Opus F7)
  const uncancelled = [];
  for (const seat of Object.values(ledger.seats)) {
    if (seat.status === "cancelled" || seat.status === "settled_pass" || seat.status === "settled_issues" || seat.status === "settled_blocked" || seat.status === "settled_gap" || seat.status === "failed" || seat.status === "dropped") {
      continue;
    }
    if (seat.taskId) {
      if (typeof adapter.driver.cancelSeat !== "function") {
        uncancelled.push({ seatId: seat.seatId, taskId: seat.taskId, code: "HOST_CAPABILITY_MISSING", reason: `Adapter "${adapter.id}" does not implement host cancelSeat` });
        continue;
      }
      try {
        const res = await adapter.driver.cancelSeat({ taskId: seat.taskId, attempt: cancelAttempt, workspaceRoot: absProject, hostPort });
        if (res?.ok === false) {
          uncancelled.push({ seatId: seat.seatId, taskId: seat.taskId, code: res.code ?? "HOST_UNAVAILABLE", reason: res.reason ?? "Host cancellation failed" });
          continue;
        }
      } catch (err) {
        if (err instanceof HostCallPendingError) return { ...err.relay, runId };
        uncancelled.push({ seatId: seat.seatId, taskId: seat.taskId, code: err.code ?? "HOST_UNAVAILABLE", reason: err.message });
        continue;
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

  if (uncancelled.length > 0) {
    return {
      status: "BLOCKED",
      code: uncancelled[0].code ?? "HOST_CAPABILITY_MISSING",
      cliExit: 3,
      runId,
      reason: `Host cancellation unproven for ${uncancelled.length} seat(s): ${uncancelled.map((u) => `${u.seatId}(${u.reason})`).join("; ")}`,
      uncancelled,
      ledger,
    };
  }

  // Finalize readonly audit if awaiting_audit after cancellation quiescence (R2-06 / Astra #4)
  ledger = finalizeAuditIfAwaiting({ repoRoot: effectiveRoot, projectRoot: absProject, ledgerStore: store, ledger });

  return {
    status: "CANCELLED",
    verdict: ledger.overallVerdict,
    cliExit: verdictToCliExit(ledger.overallVerdict),
    runId,
    ledger,
  };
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
  allowHumanResponder = false,
  relayResults = null,
  env = process.env,
  inProcessMcp = null,
}) {
  const absProject = path.resolve(projectRoot);
  if (responder !== "coordinator" && !allowHumanResponder) {
    return {
      status: "BLOCKED",
      code: "HUMAN_RESPONSE_REQUIRED",
      cliExit: 12,
      runId,
      reason: "Only trusted host reconciliation may assert responder=human (B9)",
    };
  }

  let store;
  try {
    store = new RunLedgerStore({ stateRoot, dataRoot, projectRoot: absProject, runId });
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
  const adapter = await loadAdapter(effectiveRoot, ledger.pinnedDomain.adapterId, {
    requireBundleManifest: Boolean(ledger.pinnedDomain?.bundleRoot),
  });
  const journal = new HostOperationJournal({ stateRoot, scopeKind: "run", scopeId: runId });
  // Unambiguous JSON-tuple attempt key so colon/hyphen-bearing IDs can NEVER collide (F2)
  const answerAttemptKey = JSON.stringify([seatId, seat.activeDeliveryId ?? null, nativeRequestId]);
  ledger.answerAttempts = ledger.answerAttempts ?? {};
  ledger.lastAnswerRefused = ledger.lastAnswerRefused ?? {};

  const collectCandidateAttempts = () => {
    const nums = new Set([1]);
    if (Number.isInteger(ledger.answerAttempts[answerAttemptKey])) nums.add(ledger.answerAttempts[answerAttemptKey]);
    for (const v of Object.values(ledger.answerAttempts ?? {})) {
      if (Number.isInteger(v) && v >= 1) nums.add(v);
    }
    return [...nums].sort((a, b) => b - a);
  };
  const priorV1Hash = (att) =>
    `oct-reply-${crypto
      .createHash("sha256")
      .update(JSON.stringify([seatId ?? null, seat.activeDeliveryId ?? null, nativeRequestId ?? null, att]))
      .digest("hex")
      .slice(0, 24)}`;

  let relayedCallId = null;
  if (relayResults !== null) {
    const ing = journal.ingestRelayResults(relayResults);
    if (!ing.ok) return { status: "BLOCKED", ...ing, runId };
    if (Array.isArray(ing.consumedCallIds) && ing.consumedCallIds.length === 1) {
      relayedCallId = ing.consumedCallIds[0];
    }
  } else {
    // Block ANY unresolved in-flight legacy reply_thread entry for this seat/request (using all persisted attempts, no arbitrary cap!)
    const preDoc = journal.load();
    if (preDoc?.entries) {
      const candidateAttempts = collectCandidateAttempts();
      const v1Hashes = new Set(candidateAttempts.map((a) => priorV1Hash(a)));
      const issuedLegacy = Object.entries(preDoc.entries).find(([cid, ent]) => {
        if (!ent || ent.state !== "issued" || ent.safety !== "unkeyed") return false;
        if (/^oct-reply-v2-[0-9a-f]{24}$/.test(cid)) return false;
        if (cid === `oct-reply-${nativeRequestId}`) return true;
        if (cid.startsWith(`oct-reply-${nativeRequestId}-`)) return true;
        if (cid.startsWith(`oct-reply-${seatId}-${seat.activeDeliveryId ?? "d0"}-${nativeRequestId}-`)) return true;
        if (v1Hashes.has(cid)) return true;
        return false;
      });
      if (issuedLegacy) {
        return { status: "BLOCKED", code: "UNCERTAIN_LAUNCH", cliExit: 3, runId, callId: issuedLegacy[0] };
      }
    }

    // ONLY advance answerAttempt after an EXPLICIT confirmed recorded:false refusal; preserve in-flight & ambiguous unkeyed guard!
    const curAttempt = ledger.answerAttempts[answerAttemptKey] ?? 1;
    if (ledger.lastAnswerRefused[answerAttemptKey] === curAttempt) {
      ledger.answerAttempts[answerAttemptKey] = curAttempt + 1;
      store.saveAtomic(ledger);
    } else if (!ledger.answerAttempts[answerAttemptKey]) {
      ledger.answerAttempts[answerAttemptKey] = 1;
      store.saveAtomic(ledger);
    }
  }
  let answerAttempt = ledger.answerAttempts[answerAttemptKey] ?? 1;

  // Determine legacyCallId & effective attempt:
  // 1) On relay continuation, use the exact consumed callId (and infer attempt suffix when present so refusal advances properly).
  // 2) On fresh call, positively match returned pre-upgrade entries via requestSha256 across persisted candidate attempts (retiring bare oct-reply-<req> after refusal).
  let legacyCallId = relayedCallId;
  if (relayedCallId && relayedCallId !== `oct-reply-${nativeRequestId}`) {
    const legacyAttemptPrefixes = [
      `oct-reply-${seatId}-${seat.activeDeliveryId ?? "d0"}-${nativeRequestId}-`,
      `oct-reply-${nativeRequestId}-`,
    ];
    for (const pfx of legacyAttemptPrefixes) {
      if (!relayedCallId.startsWith(pfx)) continue;
      const suffix = relayedCallId.slice(pfx.length);
      if (/^[1-9]\d{0,9}$/.test(suffix)) {
        const parsedAtt = Number(suffix);
        if (Number.isSafeInteger(parsedAtt) && parsedAtt >= answerAttempt) {
          answerAttempt = parsedAtt;
          ledger.answerAttempts[answerAttemptKey] = answerAttempt;
          store.saveAtomic(ledger);
        }
      }
      break;
    }
  }
  const jDoc = journal.load();
  if (!legacyCallId && jDoc?.entries && seat.threadId) {
    const candidateAttempts = collectCandidateAttempts();
    outer: for (const att of candidateAttempts) {
      // Skip an attempt that was already explicitly refused via recorded:false!
      if (ledger.lastAnswerRefused[answerAttemptKey] === att) continue;
      const legacyCandidates = [
        priorV1Hash(att),
        `oct-reply-${seatId}-${seat.activeDeliveryId ?? "d0"}-${nativeRequestId}-${att}`,
        `oct-reply-${nativeRequestId}-${att}`,
        ...(att === 1 && answerAttempt === 1 ? [`oct-reply-${nativeRequestId}`] : []),
      ];
      for (const cid of legacyCandidates) {
        const ent = jDoc.entries[cid];
        if (!ent) continue;
        // Skip returned confirmed-refusal entries so retries emit a fresh attempt
        if (ent.state === "returned" && ent.result?.recorded === false) continue;
        const expectedDigest = digestRequest({
          kind: "mcp.call",
          callId: cid,
          server: "octopus-collab",
          tool: "reply_thread",
          args: { thread_id: seat.threadId, message, status: "continue" },
          safety: "unkeyed",
          effectKey: cid,
        });
        if (ent.requestSha256 === expectedDigest) {
          legacyCallId = cid;
          if (att > answerAttempt) {
            answerAttempt = att;
            ledger.answerAttempts[answerAttemptKey] = answerAttempt;
            store.saveAtomic(ledger);
          }
          break outer;
        }
      }
    }
  }

  const hostPort = createJournaledHostPort({
    journal,
    projectRoot: absProject,
    hostProcessEnv: adapter.manifest.hostProcessEnv ?? [],
    sourceEnv: env,
    inProcessMcp,
  });

  let newDeliveryId = null;
  if (typeof adapter.driver.respondToRequest === "function") {
    try {
      const resp = await adapter.driver.respondToRequest({
        seatId,
        threadId: seat.threadId,
        deliveryId: seat.activeDeliveryId ?? null,
        agentId: seat.taskId,
        nativeRequestId,
        message,
        action,
        responder,
        attempt: answerAttempt,
        legacyCallId,
        hostPort,
      });
      if (resp?.ok === false) {
        if (resp.recorded === false) {
          ledger.lastAnswerRefused[answerAttemptKey] = answerAttempt;
          store.saveAtomic(ledger);
        }
        return { status: "BLOCKED", code: resp.code ?? "HUMAN_RESPONSE_REQUIRED", cliExit: resp.code === "HUMAN_RESPONSE_REQUIRED" ? 12 : 3, runId, reason: resp.reason };
      }
      ledger.lastAnswerRefused[answerAttemptKey] = null;
      newDeliveryId = resp?.newDeliveryId ?? null;
    } catch (err) {
      if (err instanceof HostCallPendingError) return { ...err.relay, runId };
      if (err instanceof UncertainLaunchError) {
        return { status: "BLOCKED", code: "UNCERTAIN_LAUNCH", cliExit: 3, runId, callId: err.callId };
      }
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
