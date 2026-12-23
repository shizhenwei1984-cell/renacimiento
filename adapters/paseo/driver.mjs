import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

function probeLocalServer(binName, envVar, env = process.env) {
  const bin = env[envVar] || binName;
  const res = spawnSync(bin, ["--version"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (res.error || res.status !== 0) {
    return { ok: false, reason: `Local server "${bin}" not reachable or failed --version` };
  }
  return { ok: true, version: res.stdout.trim() };
}

export function createDriver({ manifest }) {
  return {
    id: manifest.id,

    async probeRuntime({ workspaceRoot, route = "attached_mcp", hostPort = null, overrides = {} } = {}) {
      if (!hostPort) {
        return {
          adapterId: manifest.id,
          adapterVersion: manifest.version,
          activeSurface: route === "attached_mcp" ? "mcp" : "cli",
          route,
          workspaceRoot,
          sessionOwnershipProven: false,
          isolationEnforced: false,
          snapshotMaterialized: true,
          ...overrides,
        };
      }
      if (route === "attached_mcp") {
        const inv = await hostPort.mcp.listTools({ callId: "paseo-list-tools", server: "paseo-mcp" });
        const tools = new Set(inv.tools ?? []);
        const ok = tools.has("create_workspace") && tools.has("create_agent") && tools.has("list_pending_permissions");
        return {
          adapterId: manifest.id,
          adapterVersion: manifest.version,
          activeSurface: "mcp",
          route,
          workspaceRoot,
          sessionOwnershipProven: ok,
          isolationEnforced: false,
          snapshotMaterialized: ok,
          writeIsolatedSupported: ok,
          writeSharedSupported: ok,
          sourceTransferCleanHead: ok,
          sourceTransferDirtyVerified: false,
          artifactReturnFiles: ok,
          artifactReturnGitPatch: ok,
          freshContextSupported: ok,
          readOnlyPreventive: false,
          canSuppressBlindedMetadata: false,
          skillSuppressionProven: false,
          rawFileOpenTranscript: false,
          scopedTranscriptSummary: ok,
          ...overrides,
        };
      }
      return {
        adapterId: manifest.id,
        adapterVersion: manifest.version,
        activeSurface: "cli",
        route,
        workspaceRoot,
        sessionOwnershipProven: false,
        isolationEnforced: false,
        ...overrides,
      };
    },

    async prepareSource({ branchRef, expectedHeadSha, hostPort = null }) {
      if (!branchRef || !branchRef.startsWith("refs/heads/")) {
        return {
          ok: false,
          code: "SOURCE_REF_UNPINNABLE",
          reason: "Paseo create_workspace requires an explicit refs/heads/<name> branch ref (detached HEAD unsupported)",
        };
      }
      if (!hostPort) {
        return { ok: true, workspaceId: "ws-paseo-offline", headSha: expectedHeadSha };
      }
      const ws = await hostPort.mcp.call({
        callId: `paseo-create-ws-${branchRef}`,
        server: "paseo-mcp",
        tool: "create_workspace",
        args: { baseRef: branchRef },
        safety: "unkeyed",
      });
      if (expectedHeadSha && ws.headSha && ws.headSha !== expectedHeadSha) {
        return {
          ok: false,
          code: "SOURCE_DIGEST_MISMATCH",
          reason: `Branch ${branchRef} moved: expected ${expectedHeadSha}, workspace materialized ${ws.headSha}`,
        };
      }
      return {
        ok: Boolean(ws.workspaceId),
        workspaceId: ws.workspaceId,
        workingDirectory: ws.path ?? null,
        headSha: ws.headSha ?? expectedHeadSha,
      };
    },

    async launchGroup({ effectKey, orderedSeats = [], workspaceId = null, placement = "independent_placed", hostPort = null }) {
      if (placement !== "shared" && !workspaceId) {
        return {
          status: "BLOCKED",
          code: "PLACEMENT_UNVERIFIED",
          reason: "Paseo placed operations MUST supply workspaceId (never omit workspaceId)",
        };
      }
      if (!hostPort) {
        return {
          commandCount: orderedSeats.length,
          groupKey: effectKey,
          admissions: orderedSeats.map((s, idx) => ({
            seatId: s.seatId,
            admitted: true,
            accepted: true,
            taskId: `paseo_ag_${effectKey}_${idx + 1}`,
          })),
        };
      }

      const admissions = [];
      for (const seat of orderedSeats) {
        const ag = await hostPort.mcp.call({
          callId: `paseo-create-agent-${effectKey}-${seat.seatId}`,
          server: "paseo-mcp",
          tool: "create_agent",
          args: {
            ...(workspaceId ? { workspaceId } : {}),
            prompt: seat.goal ?? "",
            labels: { effectKey, seatId: seat.seatId },
            ...(seat.thinkingOptionId ? { settings: { thinkingOptionId: seat.thinkingOptionId } } : {}),
          },
          safety: "unkeyed",
        });
        admissions.push({
          seatId: seat.seatId,
          admitted: Boolean(ag.agentId),
          accepted: Boolean(ag.agentId),
          taskId: ag.agentId ?? null,
          deliveryId: ag.subscriptionId ?? ag.agentId ?? null,
          workingDirectory: ag.workingDirectory ?? null,
        });
      }
      return { commandCount: admissions.length, groupKey: effectKey, admissions };
    },

    /**
     * In-place permission checkpoints: coordinator may deny; allowing is human_only unless explicitly opted in.
     * Never sends updatedPermissions; preserves existing subscription without rotating activeDeliveryId.
     */
    async respondToRequest({ agentId, nativeRequestId, action = "deny", responder = "coordinator", hostPort = null }) {
      if (action === "allow" && responder !== "human") {
        return {
          ok: false,
          code: "HUMAN_RESPONSE_REQUIRED",
          reason: "Paseo permission allow is human_only; coordinator may only deny",
        };
      }
      if (hostPort) {
        await hostPort.mcp.call({
          callId: `paseo-perm-${agentId}-${nativeRequestId}`,
          server: "paseo-mcp",
          tool: "respond_permission",
          args: { agentId, requestId: nativeRequestId, decision: action },
          safety: "keyed",
        });
      }
      return { ok: true, agentId, nativeRequestId, newDeliveryId: null };
    },

    async reconcileUncertainEffect({ effectKey, hostPort = null }) {
      if (!hostPort) return { effectKey, proof: "unverifiable" };
      const res = await hostPort.mcp.call({
        callId: `paseo-list-agents-${effectKey}`,
        server: "paseo-mcp",
        tool: "list_agents",
        args: { labels: { effectKey }, includeArchived: true },
        safety: "read",
      });
      if (Array.isArray(res?.agents) && res.agents.length > 0) {
        return { effectKey, proof: "found", agents: res.agents };
      }
      return { effectKey, proof: "unverifiable" };
    },

    setup: {
      async fetchCatalog({ hostPort = null } = {}) {
        if (!hostPort) return { peers: {} };
        const res = await hostPort.mcp.call({
          callId: "paseo-list-providers",
          server: "paseo-mcp",
          tool: "list_providers",
          args: {},
          safety: "read",
        });
        return { peers: res?.peers ?? {} };
      },
    },

    distribution: {
      async attach({ dataRoot, targetDir, bundleRoot, bundleRevision, env = process.env }) {
        // Require live local Paseo server proof AND worker-visible target readability (C13)
        const srv = probeLocalServer("paseo", "PASEO_SERVER_BIN", env);
        if (!srv.ok) {
          return {
            status: "BLOCKED",
            code: "SERVER_VISIBILITY_UNPROVEN",
            cliExit: 3,
            reason: `Cannot verify Paseo server visibility: ${srv.reason}`,
          };
        }
        if (!targetDir || !fs.existsSync(targetDir)) {
          return {
            status: "BLOCKED",
            code: "SERVER_VISIBILITY_UNPROVEN",
            cliExit: 3,
            reason: `Paseo worker-visible target root not readable: ${targetDir}`,
          };
        }
        try {
          fs.accessSync(targetDir, fs.constants.R_OK);
        } catch {
          return {
            status: "BLOCKED",
            code: "SERVER_VISIBILITY_UNPROVEN",
            cliExit: 3,
            reason: `Paseo target root unreadable: ${targetDir}`,
          };
        }
        const regDir = path.join(dataRoot, "registrations");
        fs.mkdirSync(regDir, { recursive: true });
        const regFile = path.join(regDir, "paseo.json");
        const record = {
          schemaVersion: 2,
          adapterId: "paseo",
          mode: "server_verified",
          serverVersion: srv.version,
          targetDir: path.resolve(targetDir),
          bundleRoot,
          bundleRevision,
          verifiedAt: new Date().toISOString(),
        };
        fs.writeFileSync(regFile, JSON.stringify(record, null, 2) + "\n", "utf8");
        return { status: "VERIFIED", registrationFile: regFile, serverVersion: srv.version };
      },
    },
  };
}
