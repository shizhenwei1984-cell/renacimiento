import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { resolveSafeHostExecutable } from "../../runtime/host-port.mjs";

function probeServerVisibility({ binName, envVar, expectedServer, targetDir, projectRoot, env = process.env, cwd = process.cwd() }) {
  const rawBin = env[envVar] || binName;
  let safeBin;
  try {
    safeBin = resolveSafeHostExecutable(rawBin, projectRoot, env, cwd);
  } catch (err) {
    const code = err.code === "HOST_EXECUTABLE_UNTRUSTED" || err.code === "HOST_CLI_SHIM_UNSUPPORTED"
      ? err.code
      : "SERVER_VISIBILITY_UNPROVEN";
    return { ok: false, code, reason: err.message };
  }
  const probePath = targetDir ? path.resolve(targetDir) : null;
  if (!probePath) {
    return { ok: false, code: "SERVER_VISIBILITY_UNPROVEN", reason: "Missing targetDir for server visibility check" };
  }
  const res = spawnSync(safeBin, ["skills", "verify", "--path", probePath, "--json"], {
    env,
    shell: false,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error || res.status !== 0) {
    return {
      ok: false,
      code: "SERVER_VISIBILITY_UNPROVEN",
      reason: `Server visibility probe failed for "${safeBin}" (status=${res.status ?? "err"})`,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(res.stdout.trim());
  } catch {
    return {
      ok: false,
      code: "SERVER_VISIBILITY_UNPROVEN",
      reason: `Server "${safeBin}" did not return structured visibility proof JSON`,
    };
  }
  if (parsed?.server !== expectedServer || parsed?.visible !== true || parsed?.providerReadable !== true) {
    return {
      ok: false,
      code: "SERVER_VISIBILITY_UNPROVEN",
      reason: `Server "${safeBin}" did not attest ${expectedServer} visibility for ${probePath}`,
    };
  }
  const canonicalProbe = fs.existsSync(probePath) ? fs.realpathSync(probePath) : probePath;
  const rawVerified = typeof parsed.verifiedPath === "string" ? path.resolve(parsed.verifiedPath) : null;
  const canonicalVerified = rawVerified && fs.existsSync(rawVerified) ? fs.realpathSync(rawVerified) : rawVerified;
  if (!canonicalVerified || canonicalVerified !== canonicalProbe) {
    return {
      ok: false,
      code: "SERVER_VISIBILITY_UNPROVEN",
      reason: `Server "${safeBin}" attested visibility for "${parsed.verifiedPath}" instead of requested "${probePath}"`,
    };
  }
  return { ok: true, version: String(parsed.version ?? "unknown"), verifiedPath: canonicalVerified };
}

export function createDriver({ manifest }) {
  return {
    id: manifest.id,
    requiresPreparedWorkspace: true,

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

    async launchGroup({
      effectKey,
      orderedSeats = [],
      workspaceId = null,
      workspacePath = null,
      placement = "independent_placed",
      requestedAuthority = null,
      hostPort = null,
    }) {
      if (placement !== "shared" && !workspaceId) {
        return {
          status: "BLOCKED",
          code: "PLACEMENT_UNVERIFIED",
          reason: "Paseo placed operations MUST supply workspaceId (never omit workspaceId)",
        };
      }
      const defaultAuth = requestedAuthority ?? (placement === "shared" ? "read_only_audited" : "write_isolated");
      if (!hostPort) {
        return {
          commandCount: orderedSeats.length,
          groupKey: effectKey,
          admissions: orderedSeats.map((s, idx) => ({
            seatId: s.seatId,
            admitted: true,
            accepted: true,
            taskId: `paseo_ag_${effectKey}_${idx + 1}`,
            workingDirectory: workspacePath ?? `/tmp/paseo-ws-${workspaceId ?? "shared"}`,
            effectiveAuthority: s.authority ?? defaultAuth,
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
          workingDirectory: ag.workingDirectory ?? workspacePath ?? null,
          effectiveAuthority: ag.effectiveAuthority ?? seat.authority ?? defaultAuth,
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
      async preflightAttach({ targetDir, projectRoot = process.cwd(), env = process.env }) {
        const srv = probeServerVisibility({
          binName: "paseo",
          envVar: "PASEO_SERVER_BIN",
          expectedServer: "paseo",
          targetDir,
          projectRoot,
          env,
        });
        if (!srv.ok) {
          return {
            status: "BLOCKED",
            code: srv.code,
            cliExit: 3,
            reason: `Cannot verify Paseo server visibility: ${srv.reason}`,
          };
        }
        return { status: "OK", serverVersion: srv.version, verifiedPath: srv.verifiedPath };
      },

      async attach({ dataRoot, targetDir, projectRoot = process.cwd(), bundleRoot, bundleRevision, env = process.env }) {
        // Require safe host executable + real server visibility JSON proof (R2-02)
        const srv = probeServerVisibility({
          binName: "paseo",
          envVar: "PASEO_SERVER_BIN",
          expectedServer: "paseo",
          targetDir,
          projectRoot,
          env,
        });
        if (!srv.ok) {
          return {
            status: "BLOCKED",
            code: srv.code,
            cliExit: 3,
            reason: `Cannot verify Paseo server visibility: ${srv.reason}`,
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
        const serialized = JSON.stringify(record, null, 2) + "\n";
        const registrationSha256 = crypto.createHash("sha256").update(serialized, "utf8").digest("hex");
        fs.writeFileSync(regFile, serialized, "utf8");
        return { status: "VERIFIED", registrationFile: regFile, registrationSha256, serverVersion: srv.version };
      },
    },
  };
}
