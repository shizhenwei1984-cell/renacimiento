export function createDriver({ manifest }) {
  const maxRoles = manifest.extensions?.maxTeamRoles ?? 8;

  return {
    id: manifest.id,

    async probeRuntime({ workspaceRoot, overrides = {} } = {}) {
      return {
        adapterId: manifest.id,
        adapterVersion: manifest.version,
        activeSurface: "cli",
        workspaceRoot,
        durableStorePermitted: true,
        isolationEnforced: false,
        snapshotMaterialized: true,
        readOnlyPreventive: false,
        readOnlyAuditGuard: true,
        canSuppressBlindedMetadata: true,
        rawFileOpenTranscript: false,
        scopedTranscriptSummary: true,
        crossVendorAvailable: true,
        ...overrides,
      };
    },

    async prepareSource({ gitRoot, headSha, sourceDigest }) {
      return {
        ok: true,
        materialized: true,
        isolationEnforced: false,
        sourceIdentity: { gitRoot, headSha, scope: "clean_head", sourceDigest },
      };
    },

    /**
     * SE submits 1-8 ordered roles in ONE keyed `se team` command with scoped flags
     * and returns per-seat admissions preserving any missing role in the denominator.
     */
    async launchGroup({ effectKey, orderedSeats = [] }) {
      if (orderedSeats.length < 1 || orderedSeats.length > maxRoles) {
        throw new Error(`SE launchGroup requires 1..${maxRoles} roles, got ${orderedSeats.length}`);
      }
      const commandArgs = ["team", "--key", effectKey];
      const admissions = orderedSeats.map((seat, idx) => {
        if (seat.simulateMissing) {
          return {
            seatId: seat.seatId,
            admitted: false,
            taskId: null,
            deliveryId: null,
            reason: "MISSING_ROLE_IN_GROUP",
          };
        }
        commandArgs.push("--role", `${seat.seatId}:${seat.role ?? "worker"}`, ...(seat.flags ?? []));
        return {
          seatId: seat.seatId,
          admitted: true,
          taskId: `se_role_${effectKey}_${idx + 1}`,
          deliveryId: `se_run_${effectKey}_${idx + 1}`,
          effectiveAuthority: seat.authority ?? "write_isolated",
          reportFile: `.se/reports/${effectKey}/${seat.seatId}.md`,
          reason: null,
        };
      });

      return {
        commandCount: 1,
        groupKey: effectKey,
        command: ["se", ...commandArgs],
        admissions,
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

    async reconcileUncertainEffect({ effectKey }) {
      return { effectKey, correlationProof: "unverifiable_cli_exit" };
    },

    async collectArtifacts({ seatId, reportFile }) {
      return { seatId, artifacts: reportFile ? [reportFile] : [] };
    },
  };
}
