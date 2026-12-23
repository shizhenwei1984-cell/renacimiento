import crypto from "node:crypto";

import { resolveActiveAde, validateResumePin } from "./ade-resolver.mjs";
import { loadAdapter } from "./discovery.mjs";
import { createInitialPhaseLedger, reducePhase } from "./dispatch-reducer.mjs";
import { composeEvidence, measureDurableStore, measureReadOnlyAuditGuard } from "./evidence.mjs";
import { evaluateOperationGate, loadOperationsContract, verifyAdmission, verifySourceReceipt } from "./gate.mjs";
import { HostOperationJournal, computeEffectKey, digestRequest } from "./host-op.mjs";
import { HostCallPendingError, UncertainLaunchError, createJournaledHostPort } from "./host-port.mjs";
import { RunLedgerStore, resolveDataRoot, resolveStateRoot } from "./ledger-store.mjs";

export function verdictToCliExit(verdict) {
  if (verdict === "PASS") return 0;
  if (verdict === "ISSUES" || verdict === "INCOMPLETE") return 7;
  if (verdict === "BLOCKED") return 3;
  return 1; // FAILED, CANCELLED, DROPPED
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

  const runId = phaseSpec.runId ?? `run-${crypto.randomBytes(6).toString("hex")}`;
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
    bundleRevision: phaseSpec.bundleRevision ?? resolved.adapterVersion,
    canonicalCoreRoot: repoRoot,
  };

  // Persist op journal & ledger intent BEFORE the very first external call
  const journal = new HostOperationJournal({ stateRoot, scopeKind: "run", scopeId: runId });
  journal.init({
    adapterId: resolved.adapterId,
    route: resolved.route,
    command: "dispatch.start",
    pinnedDomain,
  });

  const ledgerStore = new RunLedgerStore({ stateRoot, dataRoot, projectRoot, runId });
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
      auditRequired: phaseSpec.auditRequired ?? false,
      pinnedDomain,
      seats: phaseSpec.seats ?? [],
    });
  ledgerStore.saveAtomic(ledger);

  const adapter = await loadAdapter(repoRoot, resolved.adapterId);
  const hostPort = createJournaledHostPort({
    journal,
    projectRoot,
    hostProcessEnv: adapter.manifest.hostProcessEnv ?? [],
    sourceEnv: env,
    inProcessMcp,
  });

  try {
    const coreEv = {
      ...measureDurableStore(ledgerStore.runDir),
      ...measureReadOnlyAuditGuard(repoRoot),
    };
    const hostEv = await adapter.driver.probeRuntime({
      workspaceRoot: projectRoot,
      route: resolved.route,
      hostPort,
    });
    const evidence = composeEvidence({ core: coreEv, host: hostEv });
    const contract = loadOperationsContract(repoRoot);
    const gate = evaluateOperationGate(contract, phaseSpec.operationId, evidence);
    if (!gate.allowed) {
      return { status: "BLOCKED", code: gate.code, cliExit: 3, runId, reasons: gate.reasons, disclosures: gate.disclosures };
    }

    if (typeof adapter.driver.prepareSource === "function" && phaseSpec.sourceExpected) {
      const srcReceipt = await adapter.driver.prepareSource({
        workspaceRoot: projectRoot,
        hostPort,
      });
      const srcCheck = verifySourceReceipt(phaseSpec.sourceExpected, srcReceipt);
      if (!srcCheck.ok) {
        return { status: "BLOCKED", code: srcCheck.code, cliExit: 3, runId, errors: srcCheck.errors };
      }
    }

    const seatIds = (phaseSpec.seats ?? []).map((s) => s.seatId);
    const effectKey = computeEffectKey({
      scopeKind: "run",
      scopeId: runId,
      phaseId: phaseSpec.phaseId,
      effectKind: "launchGroup",
      seats: seatIds,
      attemptId: 1,
      window: 0,
      ordinal: 0,
    });
    const requestDigest = digestRequest({ runId, phaseId: phaseSpec.phaseId, seatIds });
    ledger = reducePhase(ledger, {
      type: "GROUP_LAUNCH_INTENT",
      effectKey,
      requestDigest,
      seatIds,
    }).nextState;
    ledgerStore.saveAtomic(ledger);

    if (typeof adapter.driver.openPhase === "function" && !ledger.phaseOpened) {
      await adapter.driver.openPhase({ phaseId: phaseSpec.phaseId, idempotencyKey: `${effectKey}-open`, hostPort });
      ledger.phaseOpened = true;
      ledgerStore.saveAtomic(ledger);
    }

    const launchRes = await adapter.driver.launchGroup({
      runId,
      phaseId: phaseSpec.phaseId,
      effectKey,
      orderedSeats: phaseSpec.seats ?? [],
      hostPort,
    });

    for (const adm of launchRes.admissions ?? []) {
      const check = verifyAdmission(
        {
          freshSeat: true,
          authority: phaseSpec.requestedAuthority ?? null,
          confinementRequired: phaseSpec.confinementRequired ?? false,
          independentPlacement: phaseSpec.independentPlacement ?? false,
          callerRoot: projectRoot,
        },
        adm
      );
      if (!check.ok || adm.accepted === false) {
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
    ledgerStore.saveAtomic(ledger);

    if (typeof adapter.driver.sealPhase === "function" && !ledger.sealed) {
      const sealRes = await adapter.driver.sealPhase({
        phaseId: phaseSpec.phaseId,
        expectedCount: (launchRes.admissions ?? []).filter((a) => a.accepted !== false).length,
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

    if (ledger.phaseStatus === "settled") {
      return {
        status: "SETTLED",
        verdict: ledger.overallVerdict,
        cliExit: verdictToCliExit(ledger.overallVerdict),
        runId,
        ledger,
      };
    }

    return {
      status: "RUNNING",
      cliExit: 11,
      runId,
      ledger,
    };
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
  const store = new RunLedgerStore({ stateRoot, dataRoot, projectRoot, runId });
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

export function resumeDispatchWithPinCheck({
  stateRoot = resolveStateRoot(),
  dataRoot = resolveDataRoot(),
  projectRoot,
  runId,
  explicitAdapter = null,
  explicitRoute = null,
  relayResults = null,
  reattestResult = { ok: true },
}) {
  const store = new RunLedgerStore({ stateRoot, dataRoot, projectRoot, runId });
  const ledger = store.load();
  if (!ledger) {
    return { status: "BLOCKED", code: "TARGET_NOT_FOUND", cliExit: 4, reason: `Run "${runId}" not found` };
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
  }
  journal.advanceReadProbeGeneration();
  return {
    status: ledger.phaseStatus === "settled" ? "SETTLED" : "RUNNING",
    verdict: ledger.overallVerdict,
    cliExit: ledger.phaseStatus === "settled" ? verdictToCliExit(ledger.overallVerdict) : 11,
    runId,
    warnings: pinCheck.warnings,
    ledger,
  };
}
