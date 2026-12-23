import fs from "node:fs";
import path from "node:path";

function resolveOrcaBin(overrideBin = null, env = process.env) {
  if (overrideBin) return overrideBin;
  if (env.ORCA_CLI_COMMAND) return env.ORCA_CLI_COMMAND;
  if (process.platform === "linux") {
    // Never fall back to bare `orca` on Linux (screen reader collision)
    return "orca-ide";
  }
  return "orca-dev";
}

export function createDriver({ manifest }) {
  const maxConcurrentWindow = manifest.extensions?.maxConcurrentWindow ?? 4;

  return {
    id: manifest.id,

    async probeRuntime({ workspaceRoot, route = "host_cli", hostPort = null, orcaBin = null, overrides = {} } = {}) {
      if (!hostPort) {
        return {
          adapterId: manifest.id,
          adapterVersion: manifest.version,
          activeSurface: "cli",
          route,
          workspaceRoot,
          maxConcurrentWindow,
          sessionOwnershipProven: false,
          isolationEnforced: false,
          snapshotMaterialized: true,
          ...overrides,
        };
      }

      const bin = resolveOrcaBin(orcaBin);
      const res = await hostPort.process.run({
        callId: "orca-version",
        file: bin,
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
        maxConcurrentWindow,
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
      placement = "independent_placed",
      runStorageDir = null,
      hostPort = null,
      orcaBin = null,
      workspaceRoot = process.cwd(),
    }) {
      // Orca rejects --effort without --model
      for (const seat of orderedSeats) {
        if (seat.effort && !seat.model) {
          return {
            status: "BLOCKED",
            code: "INVALID_ROLE_CONFIG",
            reason: `Seat "${seat.seatId}" specifies --effort without --model (forbidden by Orca CLI)`,
          };
        }
      }

      const batch = orderedSeats.slice(0, maxConcurrentWindow);
      const queuedSeatIds = orderedSeats.slice(maxConcurrentWindow).map((s) => s.seatId);

      if (!hostPort) {
        return {
          commandCount: batch.length,
          groupKey: effectKey,
          admissions: batch.map((s, idx) => ({
            seatId: s.seatId,
            admitted: true,
            accepted: true,
            taskId: `orca_task_${effectKey}_${idx + 1}`,
            dispatchId: `orca_disp_${effectKey}_${idx + 1}`,
          })),
          queuedSeatIds,
        };
      }

      const bin = resolveOrcaBin(orcaBin);
      const runRes = await hostPort.process.run({
        callId: `orca-run-create-${effectKey}`,
        file: bin,
        args: ["run-create", "--key", effectKey, "--json"],
        cwd: workspaceRoot,
        safety: "unkeyed",
      });
      if (runRes.exitCode !== 0) {
        return { status: "BLOCKED", code: "HOST_UNAVAILABLE", reason: `orca run-create failed: ${runRes.stderr}` };
      }
      const runObj = JSON.parse(runRes.stdout);

      const briefsDir = runStorageDir ? path.join(runStorageDir, "orca-briefs", effectKey) : null;
      if (briefsDir) fs.mkdirSync(briefsDir, { recursive: true });

      const admissions = [];
      for (const seat of batch) {
        const taskRes = await hostPort.process.run({
          callId: `orca-task-create-${effectKey}-${seat.seatId}`,
          file: bin,
          args: ["task-create", "--run", runObj.runId, "--title", seat.seatId, "--json"],
          cwd: workspaceRoot,
          safety: "unkeyed",
        });
        if (taskRes.exitCode !== 0) {
          admissions.push({ seatId: seat.seatId, admitted: false, accepted: false, reason: "TASK_CREATE_FAILED" });
          continue;
        }
        const taskObj = JSON.parse(taskRes.stdout);
        const startArgs = [
          "worker-start",
          "--task",
          taskObj.taskId,
          "--worktree",
          placement === "shared" ? "shared" : "new-child",
          "--json",
        ];
        if (seat.goal) {
          if (briefsDir) {
            const briefFile = path.join(briefsDir, `${seat.seatId}.md`);
            fs.writeFileSync(briefFile, seat.goal, "utf8");
            startArgs.push("--prompt-file", briefFile);
          } else {
            startArgs.push("--prompt", seat.goal);
          }
        }
        if (seat.model) startArgs.push("--model", seat.model);
        if (seat.effort) startArgs.push("--effort", seat.effort);

        const startRes = await hostPort.process.run({
          callId: `orca-worker-start-${effectKey}-${seat.seatId}`,
          file: bin,
          args: startArgs,
          cwd: workspaceRoot,
          safety: "unkeyed",
        });
        if (startRes.exitCode !== 0) {
          admissions.push({ seatId: seat.seatId, admitted: false, accepted: false, taskId: taskObj.taskId, reason: "WORKER_START_FAILED" });
          continue;
        }
        const disp = JSON.parse(startRes.stdout);
        admissions.push({
          seatId: seat.seatId,
          admitted: true,
          accepted: true,
          taskId: taskObj.taskId,
          dispatchId: disp.dispatchId,
          deliveryId: disp.dispatchId,
          workingDirectory: disp.worktreePath ?? null,
          effectiveAuthority: seat.authority ?? (placement === "shared" ? "read_only_audited" : "write_isolated"),
          effectiveModel: seat.model ?? null,
        });
      }

      return { commandCount: admissions.length, runId: runObj.runId, groupKey: effectKey, admissions, queuedSeatIds };
    },

    async cancelSeat({ taskId, attempt = 1, workspaceRoot = process.cwd(), hostPort = null, orcaBin = null }) {
      if (!hostPort) return { ok: true, taskId, cancelled: true };
      const bin = resolveOrcaBin(orcaBin);
      const res = await hostPort.process.run({
        callId: `orca-worker-stop-${taskId}-${attempt}`,
        file: bin,
        args: ["worker-stop", "--task", taskId, "--json"],
        cwd: workspaceRoot,
        safety: "keyed",
      });
      if (res.exitCode !== 0) {
        return {
          ok: false,
          taskId,
          code: res.exitCode === 2 ? "HOST_CAPABILITY_MISSING" : "HOST_UNAVAILABLE",
          reason: `orca worker-stop failed (exit ${res.exitCode}): ${res.stderr}`,
        };
      }
      return { ok: true, taskId, cancelled: true };
    },

    async reconcileUncertainEffect({ effectKey, taskId = null, hostPort = null, orcaBin = null, workspaceRoot = process.cwd() }) {
      // Pre-taskId loss (run-create / task-create) is always unverifiable
      if (!taskId || !hostPort) {
        return { effectKey, proof: "unverifiable" };
      }
      const bin = resolveOrcaBin(orcaBin);
      const res = await hostPort.process.run({
        callId: `orca-dispatch-show-${taskId}`,
        file: bin,
        args: ["dispatch-show", "--task", taskId, "--json"],
        cwd: workspaceRoot,
        safety: "read",
      });
      if (res.exitCode === 0) {
        const parsed = JSON.parse(res.stdout);
        if (Array.isArray(parsed.dispatches) && parsed.dispatches.length > 0) {
          return { effectKey, proof: "found", dispatches: parsed.dispatches };
        }
      }
      return { effectKey, proof: "unverifiable" };
    },

    setup: {
      async fetchCatalog({ projectRoot = process.cwd(), hostPort = null, orcaBin = null } = {}) {
        if (!hostPort) return { peers: {} };
        const bin = resolveOrcaBin(orcaBin);
        const res = await hostPort.process.run({
          callId: "orca-agent-models",
          file: bin,
          args: ["agent", "models", "--json"],
          cwd: projectRoot,
          safety: "read",
        });
        if (res.exitCode !== 0) return { peers: {} };
        return JSON.parse(res.stdout);
      },
    },

    distribution: {
      async attach({ dataRoot, bundleRoot, bundleRevision }) {
        const pluginDir = path.join(dataRoot, "plugins", "orca", bundleRevision);
        fs.mkdirSync(pluginDir, { recursive: true });

        // Valid Orca manifest v2: NO unsupported top-level `capabilities`, empty `contributes.skills`
        const pluginManifest = {
          manifestVersion: 2,
          id: "renacimiento",
          name: "Renacimiento",
          version: manifest.version,
          execution: "trusted-worker",
          entry: "./main.mjs",
          contributes: {
            commands: [
              { id: "renacimiento.doctor", title: "Renacimiento Doctor" },
              { id: "renacimiento.refresh", title: "Renacimiento Refresh" },
            ],
            skills: [],
          },
        };
        fs.writeFileSync(path.join(pluginDir, "orca-plugin.json"), JSON.stringify(pluginManifest, null, 2) + "\n", "utf8");
        fs.writeFileSync(
          path.join(pluginDir, "main.mjs"),
          `export const BUNDLE_ROOT = ${JSON.stringify(bundleRoot)};\nexport const BUNDLE_REVISION = ${JSON.stringify(bundleRevision)};\n`,
          "utf8"
        );

        return {
          status: "ATTACHED",
          pluginDir,
          ownedFiles: ["orca-plugin.json", "main.mjs"],
          approvalCommand: `orca plugin dev load "${pluginDir}"`,
          warnings: ["INSTALLED_PENDING_APPROVAL"],
        };
      },
    },
  };
}
