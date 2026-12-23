export function createDriver({ manifest }) {
  const batches = new Map();

  return {
    id: manifest.id,

    async probeRuntime({ workspaceRoot, overrides = {} } = {}) {
      return {
        adapterId: manifest.id,
        adapterVersion: manifest.version,
        activeSurface: "gui",
        workspaceRoot,
        durableStorePermitted: true,
        isolationEnforced: false,
        snapshotMaterialized: true,
        readOnlyPreventive: true,
        readOnlyAuditGuard: false,
        canSuppressBlindedMetadata: false,
        rawFileOpenTranscript: true,
        scopedTranscriptSummary: true,
        crossVendorAvailable: true,
        ...overrides,
      };
    },

    async prepareSource({ gitRoot, headSha, sourceDigest, snapshotId = "snap-oct-1" }) {
      return {
        ok: true,
        snapshotId,
        materialized: true,
        isolationEnforced: false,
        sourceIdentity: { gitRoot, headSha, scope: "dirty_working_tree", sourceDigest, snapshotId },
      };
    },

    async openPhase({ phaseId, idempotencyKey }) {
      const batchId = `batch_${phaseId}`;
      batches.set(batchId, { phaseId, idempotencyKey, sealed: false, tasks: [] });
      return { batchId, state: "open", joinPolicy: "all", wakePolicy: "idle_only" };
    },

    async launchGroup({ batchId = "batch_default", effectKey, orderedSeats = [] }) {
      const admissions = [];
      for (let i = 0; i < orderedSeats.length; i += 1) {
        const seat = orderedSeats[i];
        const taskId = `oct_task_${effectKey}_${i + 1}`;
        const deliveryId = `oct_dlv_${effectKey}_${i + 1}_1`;
        admissions.push({
          seatId: seat.seatId,
          admitted: !seat.simulateReject,
          taskId: seat.simulateReject ? null : taskId,
          deliveryId: seat.simulateReject ? null : deliveryId,
          effectiveAuthority: seat.authority ?? "write_isolated",
          reason: seat.simulateReject ? "SEAT_REJECTED" : null,
        });
        if (batches.has(batchId) && !seat.simulateReject) {
          batches.get(batchId).tasks.push(taskId);
        }
      }
      return {
        commandCount: orderedSeats.length,
        groupKey: effectKey,
        admissions,
      };
    },

    async sealPhase({ batchId }) {
      const batch = batches.get(batchId);
      if (batch) batch.sealed = true;
      return { batchId, state: "sealed", wakeStatus: "armed" };
    },

    async respondToRequest({ seatId, nativeRequestId, newDeliveryId }) {
      return { ok: true, seatId, nativeRequestId, newDeliveryId: newDeliveryId ?? `oct_dlv_${nativeRequestId}_next` };
    },

    async cancelSeat({ taskId }) {
      return { ok: true, taskId, cancelled: true };
    },

    async reconcile({ taskIds = [] }) {
      return taskIds.map((taskId) => ({ type: "RECONCILED_OBSERVATION", taskId }));
    },

    async reconcileUncertainEffect({ effectKey }) {
      // Octopus dedup_key only matches unfinished tasks -> cannot prove fast-completed launch safely
      return { effectKey, correlationProof: "unverifiable_fast_finish" };
    },

    async collectArtifacts({ seatId, artifacts = [] }) {
      return { seatId, artifacts };
    },
  };
}
