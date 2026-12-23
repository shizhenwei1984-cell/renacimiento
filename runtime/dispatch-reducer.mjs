import fs from "node:fs";
import path from "node:path";

export const TERMINAL_SEAT_STATES = Object.freeze(
  new Set([
    "settled_pass",
    "settled_issues",
    "settled_blocked",
    "settled_gap",
    "failed",
    "cancelled",
    "dropped",
  ])
);

const VALID_JOIN_POLICIES = new Set(["all", "any", "milestone"]);

export function createInitialPhaseLedger({
  runId,
  phaseId,
  operationId,
  joinPolicy = "all",
  milestoneCount = null,
  milestoneRatio = null,
  maxConcurrent = null,
  auditRequired = false,
  pinnedDomain = null,
  sourceIdentity = null,
  requireEvidenceFields = [],
  seats = [],
}) {
  if (!VALID_JOIN_POLICIES.has(joinPolicy)) {
    throw new Error(`Invalid joinPolicy "${joinPolicy}"`);
  }
  if (!Array.isArray(seats)) {
    throw new Error("seats must be an array");
  }

  const seatMap = {};
  const seen = new Set();
  for (const s of seats) {
    if (!s || typeof s.seatId !== "string" || s.seatId.trim() === "") {
      throw new Error("Each seat requires a non-empty seatId");
    }
    if (seen.has(s.seatId)) {
      throw new Error(`Duplicate seatId "${s.seatId}"`);
    }
    seen.add(s.seatId);
    seatMap[s.seatId] = {
      seatId: s.seatId,
      status: maxConcurrent && seen.size > maxConcurrent ? "queued" : "planned",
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

  if (joinPolicy === "milestone") {
    const validCount =
      Number.isInteger(milestoneCount) && milestoneCount >= 1 && milestoneCount <= Math.max(1, seats.length);
    const validRatio = typeof milestoneRatio === "number" && milestoneRatio > 0 && milestoneRatio <= 1;
    if (!validCount && !validRatio) {
      throw new Error("milestone joinPolicy requires valid milestoneCount or milestoneRatio");
    }
  }

  return {
    schemaVersion: 2,
    runId,
    phaseId,
    operationId,
    joinPolicy,
    milestoneCount,
    milestoneRatio,
    maxConcurrent,
    auditRequired: Boolean(auditRequired),
    auditResult: null,
    pinnedDomain,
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
    lateObservations: [],
    seats: seatMap,
  };
}

function isJoinThresholdMet(state) {
  const list = Object.values(state.seats);
  if (list.length === 0) return false;
  const reportedCount = list.filter((s) =>
    s.status === "settled_pass" || s.status === "settled_issues"
  ).length;
  if (state.joinPolicy === "any") return reportedCount >= 1;
  if (state.joinPolicy === "milestone") {
    const target = state.milestoneCount ?? Math.ceil(list.length * state.milestoneRatio);
    return reportedCount >= target;
  }
  return list.every((s) => TERMINAL_SEAT_STATES.has(s.status));
}

function computeOverallVerdict(state) {
  const list = Object.values(state.seats);
  if (list.length === 0) return "BLOCKED";
  if (state.auditRequired && state.auditResult && state.auditResult.clean !== true) {
    return "BLOCKED";
  }
  if (list.some((s) => s.verdict === "BLOCKED" || s.status === "settled_blocked")) return "BLOCKED";
  if (list.some((s) => s.verdict === "ISSUES" || s.status === "settled_issues")) return "ISSUES";
  if (list.every((s) => s.status === "cancelled")) return "CANCELLED";
  if (list.some((s) => s.verdict === "GAP" || s.status === "settled_gap" || s.status === "dropped")) {
    return "INCOMPLETE";
  }
  if (list.some((s) => s.status === "failed")) {
    return list.every((s) => s.status === "failed") ? "FAILED" : "INCOMPLETE";
  }
  if (state.joinPolicy === "any" || state.joinPolicy === "milestone") {
    if (isJoinThresholdMet(state) && list.every((s) => s.status === "settled_pass" || s.status === "cancelled")) {
      return "PASS";
    }
  }
  if (list.every((s) => s.status === "settled_pass" && s.verdict === "PASS")) return "PASS";
  return "INCOMPLETE";
}

function finalizeOrDrainPhase(state, effects) {
  const list = Object.values(state.seats);
  if (list.length === 0) return;

  const allTerminal = list.every((s) => TERMINAL_SEAT_STATES.has(s.status));

  if (!allTerminal && (state.joinPolicy === "any" || state.joinPolicy === "milestone") && isJoinThresholdMet(state)) {
    if (state.phaseStatus !== "draining") {
      state.phaseStatus = "draining";
      for (const s of list) {
        if (s.status === "queued" || s.status === "planned") {
          s.status = "cancelled";
          s.verdict = "CANCELLED";
          s.reason = "early_join_threshold_met";
        } else if (!TERMINAL_SEAT_STATES.has(s.status)) {
          effects.push({
            type: "CANCEL_SEAT",
            seatId: s.seatId,
            taskId: s.taskId,
            reason: "early_join_threshold_met",
          });
        }
      }
    }
    // Recheck if cancellation of queued/planned seats made all terminal immediately
    if (!Object.values(state.seats).every((s) => TERMINAL_SEAT_STATES.has(s.status))) {
      return;
    }
  } else if (!allTerminal) {
    return;
  }

  // All seats are now quiescent/terminal
  if (state.auditRequired && !state.auditResult) {
    if (state.phaseStatus !== "awaiting_audit") {
      state.phaseStatus = "awaiting_audit";
      effects.push({ type: "RUN_AUDIT_GUARD", runId: state.runId, phaseId: state.phaseId });
    }
    return;
  }

  state.phaseStatus = "settled";
  state.overallVerdict = computeOverallVerdict(state);
}

function recordLateObservation(state, event, reason) {
  state.lateObservations.push({
    type: event.type,
    seatId: event.seatId ?? null,
    taskId: event.taskId ?? null,
    reason,
  });
}

function validateActorAndAttempt(seat, event, { requireAttempt = false, requireTaskWhenAdmitted = false } = {}) {
  if (requireAttempt && event.attemptId === undefined) return false;
  if (event.attemptId !== undefined && event.attemptId !== seat.attemptId) return false;
  if (requireTaskWhenAdmitted && seat.taskId && !event.taskId) return false;
  if (seat.taskId && event.taskId && event.taskId !== seat.taskId) return false;
  if (seat.threadId && event.threadId && event.threadId !== seat.threadId) return false;
  return true;
}

export function reducePhase(prevState, event) {
  const state = structuredClone(prevState);
  const effects = [];

  if (event.eventId && state.consumedEventIds.includes(event.eventId)) {
    return { nextState: prevState, effects: [] };
  }

  switch (event.type) {
    case "GROUP_LAUNCH_INTENT": {
      if (state.phaseStatus === "draining" || state.phaseStatus === "settled" || state.phaseStatus === "awaiting_audit") {
        return { nextState: prevState, effects: [] };
      }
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
        if (state.seats[seatId] && (state.seats[seatId].status === "planned" || state.seats[seatId].status === "queued")) {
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
      // Terminal states are strictly absorbing (B8)
      if (TERMINAL_SEAT_STATES.has(seat.status) || state.phaseStatus === "settled") {
        recordLateObservation(state, event, "late_admission_on_terminal_seat");
        effects.push({
          type: "CANCEL_ORPHAN_SEAT",
          seatId: seat.seatId,
          taskId: event.taskId ?? null,
          sessionId: event.sessionId ?? null,
        });
        break;
      }
      // Monotonic attempts: never roll back an active retry to an older superseded attemptId (C11)
      if (event.attemptId !== undefined && event.attemptId < seat.attemptId) {
        recordLateObservation(state, event, "superseded_attempt_admission");
        effects.push({
          type: "CANCEL_ORPHAN_SEAT",
          seatId: seat.seatId,
          taskId: event.taskId ?? null,
          sessionId: event.sessionId ?? null,
        });
        break;
      }
      if (state.phaseStatus === "draining") {
        seat.taskId = event.taskId ?? seat.taskId;
        effects.push({
          type: "CANCEL_SEAT",
          seatId: seat.seatId,
          taskId: event.taskId ?? null,
          reason: "admitted_during_drain",
        });
        break;
      }
      seat.status = "running";
      seat.attemptId = event.attemptId ?? seat.attemptId;
      seat.taskId = event.taskId;
      seat.sessionId = event.sessionId ?? null;
      seat.threadId = event.threadId ?? null;
      seat.activeDeliveryId = event.deliveryId ?? null;
      seat.effectiveAuthority = event.effectiveAuthority ?? null;
      seat.effectivePlacement = event.effectivePlacement ?? null;
      if (event.effectKey && state.pendingEffects[event.effectKey]) {
        const eff = state.pendingEffects[event.effectKey];
        eff.acknowledgedSeats = eff.acknowledgedSeats ?? [];
        if (!eff.acknowledgedSeats.includes(seat.seatId)) {
          eff.acknowledgedSeats.push(seat.seatId);
        }
        if (eff.seatIds.every((id) => eff.acknowledgedSeats.includes(id))) {
          eff.status = "acknowledged";
        }
      }
      break;
    }

    case "SEAT_ADMISSION_FAILED": {
      const seat = state.seats[event.seatId];
      if (!seat) break;
      if (TERMINAL_SEAT_STATES.has(seat.status)) {
        recordLateObservation(state, event, "admission_failed_on_terminal_seat");
        break;
      }
      // Preserve denominator: never delete the seat
      seat.status = "settled_blocked";
      seat.verdict = "BLOCKED";
      seat.reason = event.reason ?? "admission_failed";
      finalizeOrDrainPhase(state, effects);
      break;
    }

    case "UNCERTAIN_LAUNCH_RECONCILED": {
      const eff = state.pendingEffects[event.effectKey];
      if (!eff) break;
      const proof = event.proof ?? event.correlationProof;
      if (proof === "proven_absent" || proof === "durable_completed_and_inflight_none") {
        eff.status = "proven_not_launched";
        for (const seatId of eff.seatIds) {
          const seat = state.seats[seatId];
          if (seat && seat.status === "launching") {
            seat.status = "planned";
          }
        }
      } else if (proof === "found" && event.admission) {
        eff.status = "reconciled_found";
        const seat = state.seats[event.admission.seatId];
        if (seat && !TERMINAL_SEAT_STATES.has(seat.status)) {
          seat.status = "running";
          seat.taskId = event.admission.taskId;
          seat.sessionId = event.admission.sessionId ?? null;
          seat.threadId = event.admission.threadId ?? null;
          seat.activeDeliveryId = event.admission.deliveryId ?? null;
        }
      } else {
        // Without durable proof, NEVER blindly replay!
        eff.status = "uncertain_blocked";
        for (const seatId of eff.seatIds) {
          const seat = state.seats[seatId];
          if (seat && !TERMINAL_SEAT_STATES.has(seat.status)) {
            seat.status = "settled_blocked";
            seat.verdict = "BLOCKED";
            seat.reason = `Uncertain launch cannot be safely replayed (${proof})`;
          }
        }
        finalizeOrDrainPhase(state, effects);
      }
      break;
    }

    case "SEAT_SELF_CHECK_FAILED": {
      const seat = state.seats[event.seatId];
      if (!seat || TERMINAL_SEAT_STATES.has(seat.status)) {
        if (seat) recordLateObservation(state, event, "self_check_on_terminal_seat");
        break;
      }
      if (!validateActorAndAttempt(seat, event)) break;
      if (seat.activeDeliveryId && event.deliveryId && seat.activeDeliveryId !== event.deliveryId) break;
      seat.status = "settled_blocked";
      seat.verdict = "BLOCKED";
      seat.reason = event.reason ?? "placement_self_check_failed";
      finalizeOrDrainPhase(state, effects);
      break;
    }

    case "HOST_REQUEST_OPENED": {
      const seat = state.seats[event.seatId];
      const req = event.request;
      if (!seat || !req) break;
      if (TERMINAL_SEAT_STATES.has(seat.status)) {
        recordLateObservation(state, event, "host_request_on_terminal_seat");
        break;
      }
      if (!validateActorAndAttempt(seat, event)) break;
      // Correlate ownerRunId and ownerSeatId strictly before accepting wait
      if (req.ownerRunId !== state.runId || req.ownerSeatId !== seat.seatId || !req.nativeRequestId) {
        seat.status = "settled_blocked";
        seat.verdict = "BLOCKED";
        seat.reason = `Correlated host request mismatch (expected run=${state.runId}/seat=${seat.seatId}, got run=${req.ownerRunId}/seat=${req.ownerSeatId})`;
        finalizeOrDrainPhase(state, effects);
        break;
      }
      seat.status = "awaiting_input";
      seat.pendingRequest = structuredClone(req);
      break;
    }

    case "HOST_REQUEST_ANSWERED": {
      const seat = state.seats[event.seatId];
      if (!seat || seat.status !== "awaiting_input" || !seat.pendingRequest) break;
      const req = seat.pendingRequest;
      if (req.ownerRunId !== event.ownerRunId || req.nativeRequestId !== event.nativeRequestId) {
        break;
      }
      const responder = event.responder ?? "coordinator";
      // Enforce human_only & action authorization (B9)
      if (req.permittedResponder === "human_only" && responder !== "human") {
        const allowed = Array.isArray(req.allowedCoordinatorActions) ? req.allowedCoordinatorActions : [];
        if (!event.action || !allowed.includes(event.action)) {
          recordLateObservation(state, event, `forbidden_${responder}_action_on_human_only_request`);
          break;
        }
      }
      seat.pendingRequest = null;
      seat.status = "running";
      // Rotate activeDeliveryId ONLY when the transport issues a new turn/delivery
      if (event.newDeliveryId) {
        seat.activeDeliveryId = event.newDeliveryId;
      }
      break;
    }

    case "HOST_REQUEST_CLOSED": {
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
      if (event.newDeliveryId) {
        seat.activeDeliveryId = event.newDeliveryId;
      }
      break;
    }

    case "SEAT_OBSERVED": {
      const seat = state.seats[event.seatId];
      if (!seat) break;
      if (TERMINAL_SEAT_STATES.has(seat.status)) {
        recordLateObservation(state, event, "observation_on_terminal_seat");
        break;
      }
      if (!validateActorAndAttempt(seat, event, { requireTaskWhenAdmitted: true })) break;
      if (seat.activeDeliveryId && event.deliveryId && event.deliveryId !== seat.activeDeliveryId) {
        recordLateObservation(state, event, "stale_delivery_id");
        break;
      }
      if (event.nativeStatus === "cancelled") {
        seat.status = "cancelled";
        seat.verdict = "CANCELLED";
        seat.pendingRequest = null;
        seat.reason = event.reason ?? "cancelled";
        finalizeOrDrainPhase(state, effects);
      } else if (event.nativeStatus === "failed") {
        seat.status = "failed";
        seat.verdict = "FAILED";
        seat.pendingRequest = null;
        seat.reason = event.reason ?? "native_failed";
        finalizeOrDrainPhase(state, effects);
      } else if (event.nativeStatus === "dropped") {
        seat.status = "dropped";
        seat.verdict = "DROPPED";
        seat.pendingRequest = null;
        seat.reason = event.reason ?? "native_dropped";
        finalizeOrDrainPhase(state, effects);
      } else if ((event.nativeStatus === "done" || event.nativeStatus === "succeeded") && !event.report) {
        // Host exit 0 / done / succeeded without a valid report settles FAILED (REPORT_MISSING, exit 1) (C17)
        seat.status = "failed";
        seat.verdict = "FAILED";
        seat.pendingRequest = null;
        seat.reason = "REPORT_MISSING";
        finalizeOrDrainPhase(state, effects);
      } else if (event.pendingRequest) {
        return reducePhase(prevState, {
          type: "HOST_REQUEST_OPENED",
          eventId: event.eventId,
          seatId: event.seatId,
          attemptId: event.attemptId,
          taskId: event.taskId,
          request: event.pendingRequest,
        });
      } else if (event.report) {
        return reducePhase(prevState, {
          type: "SEAT_REPORT",
          eventId: event.eventId,
          seatId: event.seatId,
          attemptId: event.attemptId ?? seat.attemptId,
          taskId: event.taskId ?? seat.taskId,
          deliveryId: event.deliveryId ?? seat.activeDeliveryId,
          ...event.report,
        });
      }
      break;
    }

    case "SEAT_REPORT": {
      const seat = state.seats[event.seatId];
      if (!seat) break;
      if (TERMINAL_SEAT_STATES.has(seat.status)) {
        recordLateObservation(state, event, "report_on_terminal_seat");
        break;
      }
      // Reject pre-admission reports: a seat MUST be admitted (running/awaiting_input with taskId) before reporting (R2-19)
      if (seat.status === "planned" || seat.status === "queued" || seat.status === "launching" || !seat.taskId) {
        recordLateObservation(state, event, "report_before_admission");
        break;
      }
      // Strict unified validation: attemptId, native actor/taskId, and current deliveryId (C11)
      if (!validateActorAndAttempt(seat, event, { requireAttempt: true, requireTaskWhenAdmitted: true })) {
        recordLateObservation(state, event, "actor_or_attempt_mismatch");
        break;
      }
      if (seat.activeDeliveryId && event.deliveryId !== seat.activeDeliveryId) {
        recordLateObservation(state, event, "stale_delivery_id");
        break;
      }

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
          seat.taskId = null;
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
        finalizeOrDrainPhase(state, effects);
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
      seat.pendingRequest = null;
      seat.evidence = event.evidence ?? null;
      seat.reason = event.reason ?? null;
      finalizeOrDrainPhase(state, effects);
      break;
    }

    case "AUDIT_GUARD_RESULT": {
      state.auditResult = {
        clean: event.clean === true,
        violations: Array.isArray(event.violations) ? [...event.violations] : [],
      };
      finalizeOrDrainPhase(state, effects);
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

export function selectNextLaunchWindow(state, maxGroupSize = 8) {
  if (state.phaseStatus !== "open") return [];
  const all = Object.values(state.seats);
  const activeCount = all.filter((s) => s.status === "launching" || s.status === "running" || s.status === "awaiting_input").length;
  const freeSlots = state.maxConcurrent ? Math.max(0, state.maxConcurrent - activeCount) : maxGroupSize;
  const limit = Math.min(maxGroupSize, freeSlots);
  if (limit <= 0) return [];
  return all
    .filter((s) => s.status === "planned" || s.status === "queued")
    .slice(0, limit)
    .map((s) => s.seatId);
}

export class FileLedgerStore {
  constructor(filePath) {
    this.filePath = filePath;
  }

  saveAtomic(ledger) {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeSync(fd, JSON.stringify(ledger, null, 2) + "\n", null, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.filePath);
  }

  load() {
    return JSON.parse(fs.readFileSync(this.filePath, "utf8"));
  }
}
