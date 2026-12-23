import fs from "node:fs";
import path from "node:path";

const TERMINAL_SEAT_STATES = new Set([
  "settled_pass",
  "settled_issues",
  "settled_blocked",
  "settled_gap",
  "failed",
  "cancelled",
  "dropped",
]);

export function createInitialPhaseLedger({
  runId,
  phaseId,
  operationId,
  joinPolicy = "all",
  sourceIdentity = null,
  requireEvidenceFields = [],
  seats = [],
}) {
  const seatMap = {};
  for (const s of seats) {
    seatMap[s.seatId] = {
      seatId: s.seatId,
      status: "planned",
      attemptId: 1,
      taskId: null,
      sessionId: null,
      threadId: null,
      activeDeliveryId: null,
      effectiveAuthority: null,
      effectivePlacement: null,
      pendingRequest: null,
      verdict: null,
      evidence: null,
      reason: null,
    };
  }
  return {
    schemaVersion: 1,
    runId,
    phaseId,
    operationId,
    joinPolicy,
    sourceIdentity,
    requireEvidenceFields: [...requireEvidenceFields],
    phaseStatus: "open",
    overallVerdict: null,
    sealed: false,
    wakeState: { status: "none", deliveryRef: null },
    pendingEffects: {},
    consumedEventIds: [],
    consumedReportKeys: [],
    consumedWakeIds: [],
    seats: seatMap,
  };
}

function computeOverallVerdict(seats) {
  const list = Object.values(seats);
  if (list.length === 0) return "BLOCKED";
  if (list.some((s) => s.verdict === "BLOCKED" || s.status === "settled_blocked")) return "BLOCKED";
  if (list.some((s) => s.verdict === "ISSUES" || s.status === "settled_issues")) return "ISSUES";
  if (list.some((s) => s.verdict === "GAP" || s.status === "settled_gap" || s.status === "failed" || s.status === "dropped")) {
    return "INCOMPLETE";
  }
  if (list.every((s) => s.status === "settled_pass" && s.verdict === "PASS")) return "PASS";
  return null;
}

function maybeSettlePhase(state) {
  const list = Object.values(state.seats);
  if (list.length > 0 && list.every((s) => TERMINAL_SEAT_STATES.has(s.status))) {
    state.phaseStatus = "settled";
    state.overallVerdict = computeOverallVerdict(state.seats);
  }
}

export function reducePhase(prevState, event) {
  const state = structuredClone(prevState);
  const effects = [];

  if (event.eventId && state.consumedEventIds.includes(event.eventId)) {
    return { nextState: prevState, effects: [] };
  }

  switch (event.type) {
    case "GROUP_LAUNCH_INTENT": {
      if (state.pendingEffects[event.effectKey]) {
        return { nextState: prevState, effects: [] };
      }
      state.pendingEffects[event.effectKey] = {
        effectKey: event.effectKey,
        requestDigest: event.requestDigest,
        seatIds: [...event.seatIds],
        status: "in_flight",
      };
      for (const seatId of event.seatIds) {
        if (state.seats[seatId] && state.seats[seatId].status === "planned") {
          state.seats[seatId].status = "launching";
        }
      }
      effects.push({
        type: "LAUNCH_GROUP",
        effectKey: event.effectKey,
        requestDigest: event.requestDigest,
        seatIds: [...event.seatIds],
      });
      break;
    }

    case "SEAT_ADMITTED": {
      const seat = state.seats[event.seatId];
      if (!seat) break;
      seat.status = "running";
      seat.attemptId = event.attemptId ?? seat.attemptId;
      seat.taskId = event.taskId;
      seat.sessionId = event.sessionId ?? null;
      seat.threadId = event.threadId ?? null;
      seat.activeDeliveryId = event.deliveryId ?? null;
      seat.effectiveAuthority = event.effectiveAuthority ?? null;
      seat.effectivePlacement = event.effectivePlacement ?? null;
      if (event.effectKey && state.pendingEffects[event.effectKey]) {
        state.pendingEffects[event.effectKey].status = "acknowledged";
      }
      break;
    }

    case "SEAT_ADMISSION_FAILED": {
      const seat = state.seats[event.seatId];
      if (!seat) break;
      // Preserve denominator: never delete the seat
      seat.status = "settled_blocked";
      seat.verdict = "BLOCKED";
      seat.reason = event.reason ?? "admission_failed";
      maybeSettlePhase(state);
      break;
    }

    case "UNCERTAIN_LAUNCH_RECONCILED": {
      const eff = state.pendingEffects[event.effectKey];
      if (!eff) break;
      if (event.correlationProof === "durable_completed_and_inflight_none") {
        eff.status = "proven_not_launched";
      } else {
        // Without durable completed+in-flight proof, NEVER blindly replay!
        eff.status = "uncertain_blocked";
        for (const seatId of eff.seatIds) {
          const seat = state.seats[seatId];
          if (seat && !TERMINAL_SEAT_STATES.has(seat.status)) {
            seat.status = "settled_blocked";
            seat.verdict = "BLOCKED";
            seat.reason = `Uncertain launch cannot be safely replayed (${event.correlationProof})`;
          }
        }
        maybeSettlePhase(state);
      }
      break;
    }

    case "SEAT_SELF_CHECK_FAILED": {
      const seat = state.seats[event.seatId];
      if (!seat || seat.attemptId !== event.attemptId) break;
      if (seat.activeDeliveryId && event.deliveryId && seat.activeDeliveryId !== event.deliveryId) break;
      seat.status = "settled_blocked";
      seat.verdict = "BLOCKED";
      seat.reason = event.reason ?? "placement_self_check_failed";
      maybeSettlePhase(state);
      break;
    }

    case "HOST_REQUEST_OPENED": {
      const seat = state.seats[event.seatId];
      const req = event.request;
      if (!seat || !req) break;
      // Correlate ownerRunId and ownerSeatId strictly before accepting wait
      if (req.ownerRunId !== state.runId || req.ownerSeatId !== seat.seatId || !req.nativeRequestId) {
        seat.status = "settled_blocked";
        seat.verdict = "BLOCKED";
        seat.reason = `Correlated host request mismatch (expected run=${state.runId}/seat=${seat.seatId}, got run=${req.ownerRunId}/seat=${req.ownerSeatId})`;
        maybeSettlePhase(state);
        break;
      }
      seat.status = "awaiting_input";
      seat.pendingRequest = structuredClone(req);
      break;
    }

    case "HOST_REQUEST_ANSWERED": {
      const seat = state.seats[event.seatId];
      if (!seat || seat.status !== "awaiting_input" || !seat.pendingRequest) break;
      if (
        seat.pendingRequest.ownerRunId !== event.ownerRunId ||
        seat.pendingRequest.nativeRequestId !== event.nativeRequestId
      ) {
        break;
      }
      seat.pendingRequest = null;
      seat.status = "running";
      // Rotate activeDeliveryId ONLY when the transport issues a new turn/delivery
      if (event.newDeliveryId) {
        seat.activeDeliveryId = event.newDeliveryId;
      }
      break;
    }

    case "SEAT_REPORT": {
      const seat = state.seats[event.seatId];
      if (!seat || TERMINAL_SEAT_STATES.has(seat.status)) break;
      if (event.attemptId !== seat.attemptId) break;
      if (seat.activeDeliveryId && event.deliveryId !== seat.activeDeliveryId) break;

      // Scoped dedup: NEVER bare reportKey! Scope to (nativeActor/taskId, channel, reportKey)
      const scopedKey = `${event.taskId ?? seat.taskId}:${event.channel ?? "default"}:${event.reportKey}`;
      if (state.consumedReportKeys.includes(scopedKey)) {
        return { nextState: prevState, effects: [] };
      }
      state.consumedReportKeys.push(scopedKey);

      // Evidence verification for swarm/coverage contracts (max 1 respawn, 2nd miss -> GAP)
      const missingEvidence = state.requireEvidenceFields.filter(
        (field) => !event.evidence || event.evidence[field] === undefined || event.evidence[field] === ""
      );
      if (missingEvidence.length > 0 && event.verdict !== "BLOCKED") {
        if (seat.attemptId < 2) {
          seat.attemptId += 1;
          seat.status = "launching";
          seat.activeDeliveryId = null;
          effects.push({
            type: "RESPAWN_SEAT",
            seatId: seat.seatId,
            attemptId: seat.attemptId,
            missingEvidence,
          });
          break;
        }
        seat.status = "settled_gap";
        seat.verdict = "GAP";
        seat.reason = `Missing required evidence after retry: ${missingEvidence.join(", ")}`;
        maybeSettlePhase(state);
        break;
      }

      // Strictly separate transport "agreed" from semantic verdict (ISSUES != PASS)
      if (event.transportStatus === "blocked" || event.verdict === "BLOCKED") {
        seat.status = "settled_blocked";
        seat.verdict = "BLOCKED";
      } else if (event.verdict === "ISSUES") {
        seat.status = "settled_issues";
        seat.verdict = "ISSUES";
      } else if (event.verdict === "PASS" && event.transportStatus === "agreed") {
        seat.status = "settled_pass";
        seat.verdict = "PASS";
      } else {
        seat.status = "failed";
        seat.verdict = "FAILED";
      }
      seat.evidence = event.evidence ?? null;
      seat.reason = event.reason ?? null;
      maybeSettlePhase(state);
      break;
    }

    case "PHASE_SEALED": {
      if (state.sealed) return { nextState: prevState, effects: [] };
      state.sealed = true;
      state.wakeState = {
        status: event.wakeStatus ?? "armed",
        deliveryRef: event.deliveryRef ?? null,
      };
      if (event.wakeStatus === "failed" || event.wakeStatus === "ambiguous") {
        // Never reseal; trigger bounded exact-ID reconciliation
        const acceptedTaskIds = Object.values(state.seats)
          .map((s) => s.taskId)
          .filter(Boolean);
        effects.push({ type: "RECONCILE_EXACT_IDS", taskIds: acceptedTaskIds });
      }
      break;
    }

    case "WAKE_RECEIVED": {
      if (event.wakeId && state.consumedWakeIds.includes(event.wakeId)) {
        return { nextState: prevState, effects: [] };
      }
      if (event.wakeId) state.consumedWakeIds.push(event.wakeId);
      state.wakeState.status = "delivered";
      effects.push({
        type: "RECONCILE_EXACT_IDS",
        taskIds: Object.values(state.seats)
          .map((s) => s.taskId)
          .filter(Boolean),
      });
      break;
    }

    default:
      break;
  }

  if (event.eventId) {
    state.consumedEventIds.push(event.eventId);
  }
  return { nextState: state, effects };
}

export class FileLedgerStore {
  constructor(filePath) {
    this.filePath = filePath;
  }

  saveAtomic(ledger) {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  load() {
    return JSON.parse(fs.readFileSync(this.filePath, "utf8"));
  }
}
