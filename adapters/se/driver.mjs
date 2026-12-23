import fs from "node:fs";
import path from "node:path";

function loadHostConfig(adapterDir) {
  const file = path.join(adapterDir, "host.json");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function resolveSeBin(hostCfg, overrideBin = null) {
  if (overrideBin) return overrideBin;
  if (process.env[hostCfg.envOverride]) return process.env[hostCfg.envOverride];
  return hostCfg.binaryName || "se";
}

export function createDriver({ adapterDir, manifest }) {
  const maxRoles = manifest.extensions?.maxTeamRoles ?? 8;
  const hostCfg = loadHostConfig(adapterDir);

  return {
    id: manifest.id,

    async probeRuntime({ workspaceRoot, route = "host_cli", hostPort = null, seBin = null, overrides = {} } = {}) {
      if (!hostPort) {
        return {
          adapterId: manifest.id,
          adapterVersion: manifest.version,
          activeSurface: "cli",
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
          readOnlyAuditGuard: true,
          canSuppressBlindedMetadata: false,
          skillSuppressionProven: false,
          rawFileOpenTranscript: false,
          scopedTranscriptSummary: true,
          ...overrides,
        };
      }

      const bin = resolveSeBin(hostCfg, seBin);
      const [ver, status, help] = await Promise.all([
        hostPort.process.run({ callId: "se-version", file: bin, args: ["--version"], cwd: workspaceRoot, safety: "read" }),
        hostPort.process.run({ callId: "se-status", file: bin, args: ["status", "--json"], cwd: workspaceRoot, safety: "read" }),
        hostPort.process.run({ callId: "se-team-help", file: bin, args: ["team", "run", "--help"], cwd: workspaceRoot, safety: "read" }),
      ]);

      const helpText = `${help.stdout}\n${help.stderr}`;
      const missingFlags = (hostCfg.requiredTeamRunFlags ?? []).filter((f) => !helpText.includes(f));
      let statusJson = {};
      try {
        statusJson = JSON.parse(status.stdout);
      } catch {
        statusJson = {};
      }

      const flagsVerified = ver.exitCode === 0 && help.exitCode === 0 && missingFlags.length === 0;
      const sessionOwnershipProven = status.exitCode === 0 && statusJson.ok === true;

      return {
        adapterId: manifest.id,
        adapterVersion: manifest.version,
        activeSurface: "cli",
        route,
        workspaceRoot,
        version: ver.stdout.trim(),
        flagsVerified,
        missingFlags,
        sessionOwnershipProven,
        isolationEnforced: false,
        snapshotMaterialized: true,
        writeIsolatedSupported: flagsVerified,
        writeSharedSupported: flagsVerified,
        sourceTransferCleanHead: flagsVerified,
        sourceTransferDirtyVerified: flagsVerified,
        artifactReturnFiles: flagsVerified,
        artifactReturnGitPatch: flagsVerified,
        freshContextSupported: flagsVerified,
        readOnlyPreventive: false,
        canSuppressBlindedMetadata: false,
        skillSuppressionProven: false,
        rawFileOpenTranscript: false,
        scopedTranscriptSummary: true,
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

    async launchGroup({
      effectKey,
      orderedSeats = [],
      placement = "shared",
      authorization = null,
      worktree = null,
      runStorageDir = null,
      hostPort = null,
      seBin = null,
    }) {
      if (orderedSeats.length < 1 || orderedSeats.length > maxRoles) {
        throw new Error(`SE launchGroup requires 1..${maxRoles} roles, got ${orderedSeats.length}`);
      }

      if (!hostPort) {
        const commandArgs = ["team", "--key", effectKey];
        const admissions = orderedSeats.map((seat, idx) => {
          if (seat.simulateMissing) {
            return {
              seatId: seat.seatId,
              admitted: false,
              accepted: false,
              taskId: null,
              deliveryId: null,
              reason: "MISSING_ROLE_IN_GROUP",
            };
          }
          commandArgs.push("--role", `${seat.seatId}:${seat.role ?? "worker"}`, ...(seat.flags ?? []));
          return {
            seatId: seat.seatId,
            admitted: true,
            accepted: true,
            taskId: `se_role_${effectKey}_${idx + 1}`,
            deliveryId: `se_run_${effectKey}_${idx + 1}`,
            effectiveAuthority: seat.authority ?? "write_isolated",
            reportFile: `.se/reports/${effectKey}/${seat.seatId}.md`,
            reason: null,
          };
        });
        return { commandCount: 1, groupKey: effectKey, command: ["se", ...commandArgs], admissions };
      }

      // Real host execution requires explicit user authorization
      if (!authorization || authorization.kind !== "explicit_user_request" || !authorization.quote) {
        return {
          status: "BLOCKED",
          code: "HOST_AUTHORIZATION_REQUIRED",
          reason: "SE launch requires explicit user authorization quote",
        };
      }

      // One `se team run` takes ONE --worktree: multi-seat independent placement cannot share one worktree!
      if (placement !== "shared" && orderedSeats.length > 1) {
        return {
          status: "BLOCKED",
          code: "PLACEMENT_UNVERIFIED",
          reason: "SE `se team run` binds one --worktree for all roles; multi-seat independent placement cannot share a worktree",
        };
      }

      if (!runStorageDir) {
        return {
          status: "BLOCKED",
          code: "DURABLE_STORE_UNAVAILABLE",
          reason: "External runStorageDir required for SE report files (must not write inside caller worktree)",
        };
      }

      const reportsDir = path.join(runStorageDir, "se-reports", effectKey);
      const briefsDir = path.join(runStorageDir, "se-briefs", effectKey);
      fs.mkdirSync(reportsDir, { recursive: true });
      fs.mkdirSync(briefsDir, { recursive: true });

      const bin = resolveSeBin(hostCfg, seBin);
      const args = [
        "team",
        "run",
        "--notify",
        "self",
        "--idempotency-key",
        effectKey,
        "--worktree",
        worktree,
        "--output",
        "json",
      ];

      const reportBySeat = new Map();
      for (const seat of orderedSeats) {
        const promptFile = path.join(briefsDir, `${seat.seatId}.md`);
        const reportFile = path.join(reportsDir, `${seat.seatId}.md`);
        fs.writeFileSync(promptFile, seat.goal ?? `Work on ${seat.seatId}\n`, "utf8");
        reportBySeat.set(seat.seatId, reportFile);

        args.push("--label", seat.seatId);
        if (seat.provider) args.push("--provider", seat.provider);
        if (seat.model) args.push("--model", seat.model);
        if (seat.reasoning) args.push("--reasoning", seat.reasoning);
        args.push("--prompt-file", promptFile);
        args.push("--result-file", reportFile);
      }

      // Key supplied, replay safety unkeyed until P3 proves post-completion retention
      const res = await hostPort.process.run({
        callId: `se-team-run-${effectKey}`,
        file: bin,
        args,
        cwd: worktree,
        safety: "unkeyed",
      });

      if (res.exitCode !== 0) {
        return {
          status: "BLOCKED",
          code: "HOST_UNAVAILABLE",
          reason: `se team run failed with exit ${res.exitCode}: ${res.stderr.trim()}`,
        };
      }

      let parsed;
      try {
        parsed = JSON.parse(res.stdout);
      } catch (err) {
        return { status: "BLOCKED", code: "HOST_RESPONSE_INVALID", reason: `Invalid SE JSON: ${err.message}` };
      }

      const returnedByLabel = new Map((parsed.members ?? []).map((m) => [m.label, m]));
      const admissions = orderedSeats.map((seat) => {
        const m = returnedByLabel.get(seat.seatId);
        if (!m) {
          return {
            seatId: seat.seatId,
            admitted: false,
            accepted: false,
            taskId: null,
            reason: "MISSING_ROLE_IN_GROUP",
          };
        }
        return {
          seatId: seat.seatId,
          admitted: true,
          accepted: true,
          taskId: m.id ?? `${parsed.teamId}:${seat.seatId}`,
          deliveryId: parsed.teamId ?? effectKey,
          workingDirectory: worktree,
          effectiveAuthority: seat.authority ?? "write_isolated",
          effectiveModel: m.model ?? seat.model ?? null,
          reportFile: reportBySeat.get(seat.seatId),
          reason: null,
        };
      });

      return {
        commandCount: 1,
        groupKey: effectKey,
        teamId: parsed.teamId ?? null,
        admissions,
      };
    },

    async respondToRequest({ seatId, nativeRequestId }) {
      return { ok: true, seatId, nativeRequestId };
    },

    async cancelSeat({ taskId, hostPort = null }) {
      if (!hostPort) return { ok: true, taskId, cancelled: true };
      return {
        ok: false,
        supported: false,
        taskId,
        code: "HOST_CAPABILITY_MISSING",
        reason: "SE CLI does not support per-seat cancellation",
      };
    },

    async reconcile({ taskIds = [] }) {
      return taskIds.map((taskId) => ({ type: "SEAT_OBSERVED", taskId, nativeStatus: "running" }));
    },

    async reconcileUncertainEffect({ effectKey, workspaceRoot = process.cwd(), hostPort = null, seBin = null }) {
      if (!hostPort) {
        return { effectKey, proof: "unverifiable", correlationProof: "unverifiable_cli_exit" };
      }
      const bin = resolveSeBin(hostCfg, seBin);
      const res = await hostPort.process.run({
        callId: `se-team-list-${effectKey}`,
        file: bin,
        args: ["team", "list", "--output", "json"],
        cwd: workspaceRoot,
        safety: "read",
      });
      if (res.exitCode === 0) {
        try {
          const list = JSON.parse(res.stdout);
          const found = (list.teams ?? []).find((t) => t.idempotencyKey === effectKey);
          if (found) return { effectKey, proof: "found", team: found };
        } catch {
          // fall through
        }
      }
      return { effectKey, proof: "unverifiable", correlationProof: "unverifiable_cli_exit" };
    },

    async collectArtifacts({ seatId, reportFile }) {
      return { seatId, artifacts: reportFile ? [reportFile] : [] };
    },

    setup: {
      async fetchCatalog({ projectRoot = process.cwd(), hostPort = null, seBin = null } = {}) {
        if (!hostPort) return { peers: {} };
        const bin = resolveSeBin(hostCfg, seBin);
        const res = await hostPort.process.run({
          callId: "se-chat-providers",
          file: bin,
          args: ["chat", "providers", "--json"],
          cwd: projectRoot,
          safety: "read",
        });
        if (res.exitCode !== 0) return { peers: {} };
        const parsed = JSON.parse(res.stdout);
        const peers = {};
        for (const p of parsed.providers ?? []) {
          peers[p.id] = {
            vendor: p.vendor ?? null,
            modelPolicy: "advertised",
            models: p.models ?? [],
            effortLadder: p.reasoningLevels ?? ["low", "medium", "high"],
            optionKey: "reasoning",
          };
        }
        return { peers };
      },
    },
  };
}
