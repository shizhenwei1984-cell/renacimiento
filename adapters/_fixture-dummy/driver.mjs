export function createDriver({ manifest }) {
  return {
    id: manifest.id,

    async probeRuntime({ workspaceRoot, overrides = {} } = {}) {
      return {
        adapterId: manifest.id,
        adapterVersion: manifest.version,
        activeSurface: "test",
        workspaceRoot,
        durableStorePermitted: true,
        isolationEnforced: true,
        snapshotMaterialized: true,
        readOnlyPreventive: true,
        readOnlyAuditGuard: true,
        canSuppressBlindedMetadata: true,
        rawFileOpenTranscript: true,
        scopedTranscriptSummary: true,
        crossVendorAvailable: true,
        ...overrides,
      };
    },

    async prepareSource({ gitRoot, headSha, sourceDigest }) {
      return {
        ok: true,
        materialized: true,
        isolationEnforced: true,
        sourceIdentity: { gitRoot, headSha, scope: "clean_head", sourceDigest },
      };
    },

    async launchGroup({ effectKey, orderedSeats = [] }) {
      return {
        commandCount: 1,
        groupKey: effectKey,
        admissions: orderedSeats.map((seat, i) => ({
          seatId: seat.seatId,
          admitted: true,
          taskId: `dummy_task_${effectKey}_${i + 1}`,
          deliveryId: `dummy_dlv_${effectKey}_${i + 1}`,
          effectiveAuthority: seat.authority ?? "write_isolated",
          reason: null,
        })),
      };
    },

    async respondToRequest({ seatId, nativeRequestId }) {
      return { ok: true, seatId, nativeRequestId };
    },

    async cancelSeat({ taskId }) {
      return { ok: true, taskId, cancelled: true };
    },

    async reconcile({ taskIds = [] }) {
      return taskIds.map((taskId) => ({ type: "RECONCILED_OBSERVATION", taskId }));
    },

    async collectArtifacts({ seatId }) {
      return { seatId, artifacts: [] };
    },
  };
}
