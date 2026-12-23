import crypto from "node:crypto";

const REQUIRED_MCP_TOOLS = [
  "batch_open",
  "batch_seal",
  "delegate_task",
  "list_peers",
  "prepare_source_snapshot",
  "await_events",
  "read_session",
  "read_delegated_artifact",
];

export function createDriver({ manifest }) {
  const batches = new Map();

  return {
    id: manifest.id,

    async probeRuntime({ workspaceRoot, route = "attached_mcp", hostPort = null, overrides = {} } = {}) {
      if (!hostPort) {
        // Offline replay compatibility mode
        return {
          adapterId: manifest.id,
          adapterVersion: manifest.version,
          activeSurface: "gui",
          route,
          workspaceRoot,
          sessionOwnershipProven: true,
          durableStorePermitted: true,
          isolationEnforced: false,
          snapshotMaterialized: true,
          writeIsolatedSupported: true,
          writeSharedSupported: true,
          sourceTransferCleanHead: true,
          sourceTransferDirtyVerified: true,
          artifactReturnFiles: true,
          artifactReturnGitPatch: true,
          freshContextSupported: true,
          readOnlyPreventive: false,
          readOnlyAuditGuard: false,
          canSuppressBlindedMetadata: false,
          skillSuppressionProven: false,
          rawFileOpenTranscript: false,
          scopedTranscriptSummary: true,
          ...overrides,
        };
      }

      const inv = await hostPort.mcp.listTools({ callId: "oct-list-tools", server: "octopus-collab" });
      const toolSet = new Set(inv.tools ?? []);
      const missing = REQUIRED_MCP_TOOLS.filter((t) => !toolSet.has(t));
      if (missing.length > 0) {
        return {
          adapterId: manifest.id,
          adapterVersion: manifest.version,
          activeSurface: "gui",
          route,
          workspaceRoot,
          sessionOwnershipProven: false,
          missingTools: missing,
          ...overrides,
        };
      }

      // Sequential MCP probe calls so exit-10 relay steps never overwrite each other (C14)
      const peers = await hostPort.mcp.call({
        callId: "oct-list-peers",
        server: "octopus-collab",
        tool: "list_peers",
        args: {},
        safety: "read",
      });
      const caps = await hostPort.mcp.call({
        callId: "oct-caps",
        server: "octopus-collab",
        tool: "orchestrator_capabilities",
        args: {},
        safety: "read",
      });

      const strictIsolation = caps?.strict_isolation === true;
      const callerOwned = Boolean(peers?.caller_session_id);

      return {
        adapterId: manifest.id,
        adapterVersion: manifest.version,
        activeSurface: "gui",
        route,
        workspaceRoot,
        callerSessionId: peers?.caller_session_id ?? null,
        sessionOwnershipProven: callerOwned,
        isolationEnforced: strictIsolation,
        snapshotMaterialized: toolSet.has("prepare_source_snapshot"),
        writeIsolatedSupported: true,
        writeSharedSupported: true,
        sourceTransferCleanHead: true,
        sourceTransferDirtyVerified: toolSet.has("prepare_source_snapshot"),
        artifactReturnFiles: toolSet.has("read_delegated_artifact"),
        artifactReturnGitPatch: true,
        freshContextSupported: true,
        readOnlyPreventive: strictIsolation,
        canSuppressBlindedMetadata: false,
        skillSuppressionProven: false,
        rawFileOpenTranscript: false,
        scopedTranscriptSummary: toolSet.has("read_session"),
        ...overrides,
      };
    },

    async prepareSource({ gitRoot, headSha, sourceDigest, snapshotId = "snap-oct-1", hostPort = null } = {}) {
      if (!hostPort) {
        return {
          ok: true,
          snapshotId,
          materialized: true,
          isolationEnforced: false,
          sourceIdentity: { gitRoot, headSha, scope: "dirty_working_tree", sourceDigest, snapshotId },
        };
      }
      const res = await hostPort.mcp.call({
        callId: "oct-prepare-snapshot",
        server: "octopus-collab",
        tool: "prepare_source_snapshot",
        args: {},
        safety: "unkeyed",
      });
      const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
      const resolvedId = res?.snapshot_id ?? res?.source_snapshot_id ?? null;
      const hasDirtyPatch =
        res?.dirty === true ||
        (typeof res?.staged_patch_sha256 === "string" && res.staged_patch_sha256 !== EMPTY_SHA256) ||
        (typeof res?.unstaged_patch_sha256 === "string" && res.unstaged_patch_sha256 !== EMPTY_SHA256) ||
        (typeof res?.untracked_file_count === "number" && res.untracked_file_count > 0);
      return {
        ok: Boolean(resolvedId),
        snapshotId: resolvedId,
        gitRoot: res?.git_root ?? gitRoot,
        headSha: res?.head ?? res?.head_sha ?? headSha,
        scope: hasDirtyPatch ? "dirty_working_tree" : "clean_head",
        sourceDigest: res?.fingerprint ?? res?.source_digest ?? sourceDigest,
        stagedPatchSha256: res?.staged_patch_sha256 ?? null,
        unstagedPatchSha256: res?.unstaged_patch_sha256 ?? null,
        untrackedFileCount: res?.untracked_file_count ?? 0,
        readOnlyEnforcement: res?.read_only_enforcement ?? null,
        materialized: true,
        isolationEnforced: false,
      };
    },

    async openPhase({ phaseId, idempotencyKey, hostPort = null }) {
      if (!hostPort) {
        const batchId = `batch_${phaseId}`;
        batches.set(batchId, { phaseId, idempotencyKey, sealed: false, tasks: [] });
        return { batchId, state: "open", joinPolicy: "all", wakePolicy: "idle_only" };
      }
      const res = await hostPort.mcp.call({
        callId: `oct-batch-open-${idempotencyKey ?? phaseId}`,
        server: "octopus-collab",
        tool: "batch_open",
        args: {
          title: `renacimiento phase ${phaseId}`,
          join_policy: "all",
          wake_policy: "idle_only",
          idempotency_key: idempotencyKey,
        },
        safety: "keyed",
      });
      return {
        batchId: res.batch_id,
        state: res.state,
        joinPolicy: res.join_policy,
        wakePolicy: res.wake_policy,
        deduplicated: Boolean(res.deduplicated),
      };
    },

    async launchGroup({ batchId = "batch_default", effectKey, orderedSeats = [], hostPort = null }) {
      if (!hostPort) {
        const admissions = [];
        for (let i = 0; i < orderedSeats.length; i += 1) {
          const seat = orderedSeats[i];
          const taskId = `oct_task_${effectKey}_${i + 1}`;
          const deliveryId = `oct_dlv_${effectKey}_${i + 1}_1`;
          admissions.push({
            seatId: seat.seatId,
            admitted: !seat.simulateReject,
            accepted: !seat.simulateReject,
            taskId: seat.simulateReject ? null : taskId,
            deliveryId: seat.simulateReject ? null : deliveryId,
            effectiveAuthority: seat.authority ?? "write_isolated",
            reason: seat.simulateReject ? "SEAT_REJECTED" : null,
          });
          if (batches.has(batchId) && !seat.simulateReject) {
            batches.get(batchId).tasks.push(taskId);
          }
        }
        return { commandCount: orderedSeats.length, groupKey: effectKey, admissions };
      }

      const admissions = [];
      for (let i = 0; i < orderedSeats.length; i += 1) {
        const seat = orderedSeats[i];
        const receipt = await hostPort.mcp.call({
          callId: `oct-delegate-${effectKey}-${seat.seatId}`,
          server: "octopus-collab",
          tool: "delegate_task",
          args: {
            target: seat.target ?? "codex",
            title: seat.title ?? `seat ${seat.seatId}`,
            goal: seat.goal ?? "",
            batch_id: batchId,
            surface: "gui",
            permission: seat.permission ?? "full",
            isolation: seat.isolation ?? "shared",
            ...(seat.model ? { model: seat.model } : {}),
            ...(seat.effort ? { effort: seat.effort } : {}),
            ...(seat.snapshotId ? { source_snapshot_id: seat.snapshotId } : {}),
          },
          safety: "unkeyed",
        });

        admissions.push({
          seatId: seat.seatId,
          admitted: Boolean(receipt?.task_id) && receipt?.deduplicated !== true,
          accepted: Boolean(receipt?.task_id),
          deduplicated: Boolean(receipt?.deduplicated),
          taskId: receipt?.task_id ?? null,
          sessionId: receipt?.session_id ?? null,
          threadId: receipt?.thread_id ?? null,
          deliveryId: receipt?.delivery_id ?? null,
          workingDirectory: receipt?.working_directory ?? null,
          isolationEnforced: receipt?.isolation_enforced === true,
          effectiveAuthority: receipt?.permission_mode === "plan" ? "read_only_enforced" : seat.authority ?? "write_isolated",
          effectiveModel: receipt?.model ?? null,
          reason: receipt?.deduplicated ? "ADMISSION_MISMATCH" : null,
        });
      }
      return { commandCount: orderedSeats.length, groupKey: effectKey, admissions };
    },

    async sealPhase({ batchId, expectedCount, idempotencyKey, attempt = 1, hostPort = null }) {
      if (!hostPort) {
        const batch = batches.get(batchId);
        if (batch) batch.sealed = true;
        return { ok: true, batchId, state: "sealed", wakeStatus: "armed" };
      }
      const res = await hostPort.mcp.call({
        callId: `oct-seal-${batchId}-${attempt}`,
        server: "octopus-collab",
        tool: "batch_seal",
        args: {
          batch_id: batchId,
          ...(expectedCount !== undefined ? { expected_count: expectedCount } : {}),
          ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
        },
        safety: "keyed",
      });
      // Require affirmative sealed/settled proof; reject error envelopes (isError:true) and missing/empty state (Astra-R4 #6)
      if (
        !res ||
        res.ok === false ||
        res.isError === true ||
        (res.state !== "sealed" && res.state !== "settled")
      ) {
        return {
          ok: false,
          batchId,
          state: res?.state ?? "open",
          code: res?.code ?? "HOST_UNAVAILABLE",
          reason: res?.reason ?? `batch_seal did not confirm sealed/settled (state=${JSON.stringify(res?.state ?? null)})`,
        };
      }
      const wakeStatus =
        res.wake_delivery_state === "failed"
          ? "failed"
          : res.wake_delivery_state === "ambiguous"
            ? "ambiguous"
            : res.wake_delivered
              ? "delivered"
              : "armed";
      return { ok: true, batchId, state: res.state, wakeStatus, deliveryRef: res.wake_delivery ?? null };
    },

    async respondToRequest({ seatId, threadId, deliveryId = null, nativeRequestId, message, attempt = 1, legacyCallId = null, newDeliveryId, hostPort = null }) {
      if (!hostPort) {
        return { ok: true, recorded: true, seatId, nativeRequestId, newDeliveryId: newDeliveryId ?? `oct_dlv_${nativeRequestId}_next` };
      }
      // Versioned, unambiguous tuple-hashed callId (distinct prefix `oct-reply-v2-` so new entries never match legacy patterns, F1/F3)
      const tupleHash = crypto
        .createHash("sha256")
        .update(JSON.stringify([seatId ?? null, deliveryId ?? null, nativeRequestId ?? null, attempt]))
        .digest("hex")
        .slice(0, 24);
      const callId = legacyCallId ?? `oct-reply-v2-${tupleHash}`;
      const res = await hostPort.mcp.call({
        callId,
        server: "octopus-collab",
        tool: "reply_thread",
        args: { thread_id: threadId, message, status: "continue" },
        safety: "unkeyed",
      });
      if (!res || res.ok === false || res.isError === true || res.recorded === false) {
        return {
          ok: false,
          recorded: res?.recorded === false ? false : res?.recorded ?? null,
          seatId,
          nativeRequestId,
          code: res?.code ?? "HOST_UNAVAILABLE",
          reason: res?.reason ?? "Octopus reply_thread rejected",
        };
      }
      return { ok: true, recorded: true, seatId, nativeRequestId, newDeliveryId: res?.delivery_id ?? newDeliveryId ?? null };
    },

    async cancelSeat({ taskId, attempt = 1, hostPort = null }) {
      if (!hostPort) return { ok: true, taskId, cancelled: true };
      const res = await hostPort.mcp.call({
        callId: `oct-cancel-${taskId}-${attempt}`,
        server: "octopus-collab",
        tool: "cancel_task",
        args: { task_id: taskId },
        safety: "keyed",
      });
      if (res?.ok === false || res?.cancelled === false) {
        return {
          ok: false,
          taskId,
          cancelled: false,
          code: res?.code ?? "HOST_UNAVAILABLE",
          reason: res?.reason ?? "Octopus cancel_task rejected",
        };
      }
      return { ok: true, taskId, cancelled: true };
    },

    async reconcile({ taskIds = [], hostPort = null }) {
      if (!hostPort) {
        return taskIds.map((taskId) => ({ type: "SEAT_OBSERVED", taskId, nativeStatus: "running" }));
      }
      const res = await hostPort.mcp.call({
        callId: `oct-reconcile-${taskIds.join("-")}`,
        server: "octopus-collab",
        tool: "await_events",
        args: { after_seq: 0, ids: taskIds, timeout_seconds: 0 },
        safety: "read",
      });
      return (res?.events ?? []).map((ev) => {
        const p = ev.payload ?? {};
        const taskId = ev.task_id ?? p.task_id ?? null;
        const threadId = ev.thread_id ?? p.thread_id ?? null;
        const deliveryId = p.result_delivery_id ?? p.delivery_id ?? ev.delivery_id ?? null;
        const rawStatus = p.outcome ?? p.status ?? "running";
        const nativeStatus =
          rawStatus === "agreed"
            ? "done"
            : rawStatus === "blocked"
              ? "failed"
              : rawStatus === "continue"
                ? "running"
                : rawStatus;
        const pendingRequest =
          rawStatus === "needs_input" || p.status === "needs_input" || p.pending_request
            ? p.pending_request ?? {
                nativeRequestId: p.request_id ?? deliveryId ?? `req-${taskId ?? "unknown"}`,
                kind: p.request_kind ?? "question",
                prompt: p.question ?? p.message ?? "",
                permittedResponder: p.permitted_responder ?? "coordinator",
                allowedCoordinatorActions: p.allowed_coordinator_actions ?? ["reply"],
              }
            : null;
        return {
          type: "SEAT_OBSERVED",
          seatId: p.seat_id ?? null,
          taskId,
          threadId,
          deliveryId,
          nativeStatus,
          rawOutput: p.raw_output ?? p.message ?? null,
          summary: p.summary ?? null,
          artifacts: Array.isArray(p.artifacts) ? p.artifacts : null,
          modifiedFiles: Array.isArray(p.modified_files) ? p.modified_files : null,
          report: p.report ?? null,
          pendingRequest,
        };
      });
    },

    async reconcileUncertainEffect({ effectKey }) {
      // Octopus dedup_key only matches unfinished tasks & await_events inbox is bounded -> cannot prove absence (P1)
      return { effectKey, proof: "unverifiable", correlationProof: "unverifiable_fast_finish" };
    },

    async collectArtifacts({ seatId, taskId, artifactPath, artifacts = [], hostPort = null }) {
      if (!hostPort) return { ok: true, seatId, artifacts };
      const res = await hostPort.mcp.call({
        callId: `oct-art-${seatId}-${artifactPath}`,
        server: "octopus-collab",
        tool: "read_delegated_artifact",
        args: { task_id: taskId, path: artifactPath },
        safety: "read",
      });
      const content = res?.content ?? "";
      const sha256 = crypto.createHash("sha256").update(content, "utf8").digest("hex");
      if (res?.sha256 && res.sha256 !== sha256) {
        return { ok: false, code: "ARTIFACT_UNVERIFIED", reason: "SHA-256 mismatch on read_delegated_artifact" };
      }
      return { ok: true, seatId, taskId, path: artifactPath, content, sha256 };
    },

    setup: {
      async fetchCatalog({ hostPort = null } = {}) {
        if (!hostPort) return { peers: {} };
        const peersRes = await hostPort.mcp.call({
          callId: "oct-setup-list-peers",
          server: "octopus-collab",
          tool: "list_peers",
          args: {},
          safety: "read",
        });
        const peers = {};
        for (const ag of peersRes?.available_agents ?? []) {
          peers[ag.agent_id] = {
            vendor: ag.model_vendor ?? null,
            modelPolicy: "opaque",
            models: [],
            effortLadder: [],
          };
        }
        return { peers };
      },
    },
  };
}
