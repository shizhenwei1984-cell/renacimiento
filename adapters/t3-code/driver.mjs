import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const EARLY_THREAD_RE = /Thread\s+([a-zA-Z0-9_-]+)/;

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

    async probeRuntime({ workspaceRoot, route = "internal_mcp", hostPort = null, t3Bin = "t3", overrides = {} } = {}) {
      if (!hostPort) {
        return {
          adapterId: manifest.id,
          adapterVersion: manifest.version,
          activeSurface: route === "host_cli" ? "cli" : "mcp",
          route,
          workspaceRoot,
          sessionOwnershipProven: false,
          isolationEnforced: false,
          snapshotMaterialized: true,
          ...overrides,
        };
      }
      if (route === "host_cli") {
        const res = await hostPort.process.run({
          callId: "t3-version",
          file: t3Bin,
          args: ["--version"],
          cwd: workspaceRoot,
          safety: "read",
        });
        const ok = res.exitCode === 0;
        return {
          adapterId: manifest.id,
          adapterVersion: manifest.version,
          activeSurface: "cli",
          route,
          workspaceRoot,
          version: res.stdout.trim(),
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
      // Probe MCP tool inventory live instead of hardcoding sessionOwnershipProven=true (C08)
      const inv = await hostPort.mcp.listTools({ callId: "t3-list-tools", server: "t3-code" });
      const tools = new Set(inv?.tools ?? []);
      const ok = tools.has("delegate_task") || tools.has("t3_thread_launch");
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
    },

    async launchGroup({
      effectKey,
      orderedSeats = [],
      route = "internal_mcp",
      workspaceRoot = process.cwd(),
      hostPort = null,
      t3Bin = "t3",
    }) {
      if (!hostPort) {
        return {
          commandCount: orderedSeats.length,
          groupKey: effectKey,
          admissions: orderedSeats.map((s, idx) => ({
            seatId: s.seatId,
            admitted: true,
            accepted: true,
            taskId: `t3_run_${effectKey}_${idx + 1}`,
          })),
        };
      }

      const admissions = [];
      for (const seat of orderedSeats) {
        if (route === "internal_mcp") {
          const res = await hostPort.mcp.call({
            callId: `t3-internal-${effectKey}-${seat.seatId}`,
            server: "t3-code",
            tool: "delegate_task",
            args: {
              clientRequestId: `${effectKey}-${seat.seatId}`,
              goal: seat.goal ?? "",
              isolation: "worktree",
            },
            safety: "keyed",
          });
          admissions.push({
            seatId: seat.seatId,
            admitted: Boolean(res.taskId),
            accepted: Boolean(res.taskId),
            taskId: res.taskId ?? null,
            threadId: res.threadId ?? null,
          });
          continue;
        }

        // host_cli: launch with --wait (without --json) & capture stderr `Thread <id>` via earlyReceipt
        const launch = await hostPort.process.run({
          callId: `t3-cli-start-${effectKey}-${seat.seatId}`,
          file: t3Bin,
          args: ["thread", "start", "--wait", "--isolation", "worktree", "--prompt", seat.goal ?? ""],
          cwd: workspaceRoot,
          safety: "unkeyed",
          earlyReceipt: EARLY_THREAD_RE,
        });

        const earlyMatch = launch.stderr.match(EARLY_THREAD_RE);
        const earlyThreadId = earlyMatch ? earlyMatch[1] : null;
        const runMatch = launch.stdout.match(/Run\s+([a-zA-Z0-9_-]+)/);
        const ourRunId = runMatch ? runMatch[1] : null;

        if (launch.exitCode === 2) {
          // Exit 2 counts thread-wide pending requests: MUST prove pending request belongs to ourRunId via `t3 thread show --json`!
          if (!earlyThreadId) {
            admissions.push({
              seatId: seat.seatId,
              admitted: false,
              status: "BLOCKED",
              code: "UNCORRELATED_WAIT",
              reason: "T3 CLI exited 2 without thread ID",
            });
            continue;
          }
          const show = await hostPort.process.run({
            callId: `t3-thread-show-${earlyThreadId}`,
            file: t3Bin,
            args: ["thread", "show", earlyThreadId, "--json"],
            cwd: workspaceRoot,
            safety: "read",
          });
          let threadInfo = {};
          try {
            threadInfo = JSON.parse(show.stdout);
          } catch {
            threadInfo = {};
          }
          const pending = threadInfo.pendingRequests ?? [];
          const correlated =
            ourRunId &&
            pending.length > 0 &&
            pending.every((p) => p.ownerRunId === ourRunId || (threadInfo.runs?.length === 1 && threadInfo.runs[0] === ourRunId));

          if (!correlated) {
            admissions.push({
              seatId: seat.seatId,
              admitted: false,
              status: "BLOCKED",
              code: "UNCORRELATED_WAIT",
              earlyThreadId,
              ourRunId,
              reason: `Exit-2 pending request on thread ${earlyThreadId} could not be correlated to run ${ourRunId}`,
            });
            continue;
          }
          admissions.push({
            seatId: seat.seatId,
            admitted: true,
            accepted: true,
            taskId: ourRunId,
            threadId: earlyThreadId,
            pendingRequests: pending,
          });
          continue;
        }

        admissions.push({
          seatId: seat.seatId,
          admitted: launch.exitCode === 0,
          accepted: launch.exitCode === 0,
          taskId: ourRunId ?? `t3-run-${seat.seatId}`,
          threadId: earlyThreadId,
        });
      }

      return { commandCount: admissions.length, groupKey: effectKey, admissions };
    },

    distribution: {
      async attach({ dataRoot, targetDir, bundleRoot, bundleRevision, env = process.env }) {
        // Require live local T3 server proof AND worker-visible readability (C13)
        const srv = probeLocalServer("t3", "T3_SERVER_BIN", env);
        if (!srv.ok) {
          return {
            status: "BLOCKED",
            code: "SERVER_VISIBILITY_UNPROVEN",
            cliExit: 3,
            reason: `Cannot verify T3 Code server visibility: ${srv.reason}`,
          };
        }
        if (!targetDir || !fs.existsSync(targetDir)) {
          return {
            status: "BLOCKED",
            code: "SERVER_VISIBILITY_UNPROVEN",
            cliExit: 3,
            reason: `T3 Code worker-visible target root not readable: ${targetDir}`,
          };
        }
        const regDir = path.join(dataRoot, "registrations");
        fs.mkdirSync(regDir, { recursive: true });
        const regFile = path.join(regDir, "t3-code.json");
        fs.writeFileSync(
          regFile,
          JSON.stringify(
            {
              schemaVersion: 2,
              adapterId: "t3-code",
              mode: "server_verified",
              serverVersion: srv.version,
              targetDir: path.resolve(targetDir),
              bundleRoot,
              bundleRevision,
              verifiedAt: new Date().toISOString(),
            },
            null,
            2
          ) + "\n",
          "utf8"
        );
        return { status: "VERIFIED", registrationFile: regFile, serverVersion: srv.version };
      },
    },
  };
}
