import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function loadHostConfig(adapterDir) {
  const file = path.join(adapterDir, "host.json");
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function canonicalWorktreePath(worktreePath) {
  if (!worktreePath) return worktreePath;
  const resolved = path.resolve(worktreePath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function findOnPath(binName) {
  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // keep searching
    }
  }
  return null;
}

function resolveSeBin(hostCfg, overrideBin = null) {
  if (overrideBin) return overrideBin;
  if (process.env[hostCfg.envOverride]) return process.env[hostCfg.envOverride];
  const binName = hostCfg.binaryName || "se";
  const onPath = findOnPath(binName);
  if (onPath) return binName;
  const candidates = [
    path.join(os.homedir(), ".super.engineering", "bin", binName),
    ...(hostCfg.appBundleCandidates ?? []),
  ];
  for (const cand of candidates) {
    try {
      fs.accessSync(cand, fs.constants.X_OK);
      if (fs.statSync(cand).isFile()) return cand;
    } catch {
      // try next candidate
    }
  }
  return binName;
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
      const [ver, status, help, caps] = await Promise.all([
        hostPort.process.run({ callId: "se-version", file: bin, args: ["--version"], cwd: workspaceRoot, safety: "read" }),
        hostPort.process.run({ callId: "se-status", file: bin, args: ["status", "--json"], cwd: workspaceRoot, safety: "read" }),
        hostPort.process.run({ callId: "se-team-help", file: bin, args: ["team", "run", "--help"], cwd: workspaceRoot, safety: "read" }),
        hostPort.process.run({ callId: "se-layout-caps", file: bin, args: ["layout", "capabilities", "--output", "json"], cwd: workspaceRoot, safety: "read" }),
      ]);

      const helpText = `${help.stdout}\n${help.stderr}`;
      const missingFlags = (hostCfg.requiredTeamRunFlags ?? []).filter((f) => !helpText.includes(f));
      let statusJson = {};
      try {
        statusJson = JSON.parse(status.stdout);
      } catch {
        statusJson = {};
      }
      let capsJson = {};
      try {
        capsJson = JSON.parse(caps.stdout);
      } catch {
        capsJson = {};
      }
      const capsResp = capsJson.response ?? capsJson;
      const teamRunsAllowed = caps.exitCode === 0 && typeof capsResp.team_runs === "boolean" ? capsResp.team_runs : true;

      const flagsVerified = ver.exitCode === 0 && help.exitCode === 0 && missingFlags.length === 0 && teamRunsAllowed;
      const sessionOwnershipProven = status.exitCode === 0 && statusJson.ok === true;

      return {
        adapterId: manifest.id,
        adapterVersion: manifest.version,
        activeSurface: "cli",
        route,
        workspaceRoot,
        version: ver.stdout.trim(),
        apiVersion: statusJson.api_version ?? null,
        teamRunsEnabled: teamRunsAllowed,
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
      const canonWorktree = canonicalWorktreePath(worktree);
      const args = [
        "team",
        "run",
        "--notify",
        "self",
        "--idempotency-key",
        effectKey,
        "--worktree",
        canonWorktree,
        "--output",
        "json",
      ];

      const reportBySeat = new Map();
      for (const seat of orderedSeats) {
        const promptFile = path.join(briefsDir, `${seat.seatId}.md`);
        const reportFile = path.join(reportsDir, `${seat.seatId}.md`);
        const baseGoal = seat.goal ?? `Work on ${seat.seatId}`;
        const promptText = [
          baseGoal,
          "",
          `External brief copy: ${promptFile}`,
          `Pass --result-file ${reportFile} when calling se team report.`,
        ].join("\n");
        fs.writeFileSync(promptFile, `${promptText}\n`, "utf8");
        reportBySeat.set(seat.seatId, reportFile);

        args.push("--label", seat.seatId);
        if (seat.provider) args.push("--provider", seat.provider);
        if (seat.model) args.push("--model", seat.model);
        if (seat.reasoning) args.push("--reasoning", seat.reasoning);
        args.push("--prompt", promptText);
      }

      // Key supplied; active & post-cancel replay verified on live SE api=46, kept unkeyed until post-restart retention is proven
      const res = await hostPort.process.run({
        callId: `se-team-run-${effectKey}`,
        file: bin,
        args,
        cwd: canonWorktree,
        safety: "unkeyed",
      });

      if (res.exitCode !== 0) {
        return {
          status: "BLOCKED",
          code: "HOST_UNAVAILABLE",
          reason: `se team run failed with exit ${res.exitCode}: ${(res.stderr || res.stdout).trim()}`,
        };
      }

      let parsed;
      try {
        parsed = JSON.parse(res.stdout);
      } catch (err) {
        return { status: "BLOCKED", code: "HOST_RESPONSE_INVALID", reason: `Invalid SE JSON: ${err.message}` };
      }

      if (parsed.kind === "cli_error") {
        return {
          status: "BLOCKED",
          code: parsed.error?.code === "idempotency_conflict" ? "ADMISSION_MISMATCH" : "HOST_UNAVAILABLE",
          reason: parsed.error?.message ?? "se team run returned cli_error",
        };
      }

      const runObj = parsed.response?.run ?? parsed;
      const teamId = runObj.id ?? parsed.teamId ?? null;
      const idempotentReplay = parsed.response?.idempotent_replay === true;
      const roleList = Array.isArray(runObj.roles) ? runObj.roles : Array.isArray(parsed.members) ? parsed.members : [];
      const returnedByLabel = new Map(roleList.map((m) => [m.label, m]));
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
          deduplicated: idempotentReplay,
          taskId: m.stable_target_id ?? m.id ?? `${teamId}:${seat.seatId}`,
          deliveryId: teamId ?? effectKey,
          workingDirectory: runObj.worktree_path ?? canonWorktree,
          effectiveAuthority: seat.authority ?? "write_isolated",
          effectiveModel: m.model ?? seat.model ?? null,
          reportFile: reportBySeat.get(seat.seatId),
          reason: null,
        };
      });

      return {
        commandCount: 1,
        groupKey: effectKey,
        teamId,
        idempotentReplay,
        admissions,
      };
    },

    async respondToRequest({ seatId, nativeRequestId }) {
      return { ok: true, seatId, nativeRequestId };
    },

    async cancelSeat({ taskId, attempt = 1, workspaceRoot = process.cwd(), hostPort = null, seBin = null }) {
      if (!hostPort) return { ok: true, taskId, cancelled: true };
      const bin = resolveSeBin(hostCfg, seBin);
      const canonWorktree = canonicalWorktreePath(workspaceRoot);
      const target = String(taskId).startsWith("id:") || String(taskId).startsWith("label:") ? String(taskId) : `id:${taskId}`;
      const res = await hostPort.process.run({
        callId: `se-agent-stop-${taskId}-${attempt}`,
        file: bin,
        args: ["agent", "stop", "--to", target, "--worktree", canonWorktree, "--output", "json"],
        cwd: canonWorktree,
        safety: "keyed",
      });
      if (res.exitCode !== 0) {
        return {
          ok: false,
          taskId,
          cancelled: false,
          code: "HOST_UNAVAILABLE",
          reason: `se agent stop failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).trim()}`,
        };
      }
      try {
        const parsed = JSON.parse(res.stdout);
        const targets = parsed.response?.targets ?? [];
        const matched = targets.length > 0 && targets.every((t) => t.ok === true);
        if (!matched) {
          return {
            ok: false,
            taskId,
            cancelled: false,
            code: "HOST_UNAVAILABLE",
            reason: parsed.error?.message ?? "se agent stop did not confirm ok=true",
          };
        }
        return { ok: true, taskId, cancelled: true };
      } catch (err) {
        return {
          ok: false,
          taskId,
          cancelled: false,
          code: "HOST_RESPONSE_INVALID",
          reason: `Invalid se agent stop JSON: ${err.message}`,
        };
      }
    },

    async reconcile({ taskIds = [], teamId = null, workspaceRoot = process.cwd(), hostPort = null, seBin = null } = {}) {
      if (!hostPort || !teamId) {
        return taskIds.map((taskId) => ({ type: "SEAT_OBSERVED", taskId, nativeStatus: "running" }));
      }
      const bin = resolveSeBin(hostCfg, seBin);
      const canonWorktree = canonicalWorktreePath(workspaceRoot);
      const res = await hostPort.process.run({
        callId: `se-team-status-${teamId}`,
        file: bin,
        args: ["team", "status", "--run", teamId, "--worktree", canonWorktree, "--output", "json"],
        cwd: canonWorktree,
        safety: "read",
      });
      if (res.exitCode !== 0) return [];
      let parsed;
      try {
        parsed = JSON.parse(res.stdout);
      } catch {
        return [];
      }
      const runObj = parsed.response?.run;
      if (!runObj || !Array.isArray(runObj.roles)) return [];
      const runCancelled = runObj.state === "Cancelled";
      return runObj.roles.map((r) => {
        const st = String(r.state ?? "").toLowerCase();
        const nativeStatus = runCancelled
          ? "cancelled"
          : st === "done" || st === "completed" || st === "reported"
            ? "done"
            : st === "failed" || st === "error"
              ? "failed"
              : st === "cancelled"
                ? "cancelled"
                : "running";
        return {
          type: "SEAT_OBSERVED",
          seatId: r.label ?? null,
          taskId: r.stable_target_id ?? null,
          deliveryId: runObj.id ?? teamId,
          nativeStatus,
          rawOutput: typeof r.report === "string" ? r.report : r.report?.summary ?? null,
          report: r.report ?? null,
        };
      });
    },

    async reconcileUncertainEffect({ effectKey, workspaceRoot = process.cwd(), hostPort = null, seBin = null }) {
      if (!hostPort) {
        return { effectKey, proof: "unverifiable", correlationProof: "unverifiable_cli_exit" };
      }
      const bin = resolveSeBin(hostCfg, seBin);
      const canonWorktree = canonicalWorktreePath(workspaceRoot);
      const res = await hostPort.process.run({
        callId: `se-team-list-${effectKey}`,
        file: bin,
        args: ["team", "list", "--worktree", canonWorktree, "--output", "json"],
        cwd: canonWorktree,
        safety: "read",
      });
      if (res.exitCode === 0) {
        try {
          const list = JSON.parse(res.stdout);
          const runs = list.response?.runs ?? list.teams ?? [];
          const found = runs.find((t) => (t.idempotency_key ?? t.idempotencyKey) === effectKey);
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
          if (p.enabled === false) continue;
          const key = p.provider_key ?? p.id;
          if (!key) continue;
          const rawModels = Array.isArray(p.models) ? p.models : [];
          const modelIds = rawModels
            .map((m) => (typeof m === "string" ? m : m?.id ?? null))
            .filter(Boolean);
          const effortSet = new Set();
          for (const e of p.supported_reasoning_efforts ?? p.reasoningLevels ?? []) {
            if (typeof e === "string" && e) effortSet.add(e);
          }
          for (const m of rawModels) {
            if (m && typeof m === "object" && Array.isArray(m.supported_reasoning_efforts)) {
              for (const e of m.supported_reasoning_efforts) {
                if (typeof e === "string" && e) effortSet.add(e);
              }
            }
          }
          peers[key] = {
            vendor: p.vendor ?? null,
            modelPolicy: "advertised",
            models: modelIds,
            effortLadder: [...effortSet],
            optionKey: "reasoning",
          };
        }
        return { peers };
      },
    },
  };
}
