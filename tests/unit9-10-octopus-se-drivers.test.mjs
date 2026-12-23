import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as runtime from "../runtime/index.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("U9-1: real Octopus driver drives HostPort MCP calls, validates required tools, rejects dedup fresh seat, and fetches setup catalog", async () => {
  const { createFakeOctopusMcp } = await import("./fakes/octopus/fake-mcp.mjs");
  const oct = await runtime.loadAdapter(REPO_ROOT, "octopus");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u9-oct-"));
  try {
    const journal = new runtime.HostOperationJournal({ stateRoot: tmp, scopeKind: "run", scopeId: "r-oct-1" });
    journal.init({ adapterId: "octopus", route: "attached_mcp", command: "dispatch.start" });

    const fakeMcp = createFakeOctopusMcp();
    const hostPort = runtime.createJournaledHostPort({ journal, projectRoot: tmp, inProcessMcp: fakeMcp });

    const probe = await oct.driver.probeRuntime({ workspaceRoot: tmp, route: "attached_mcp", hostPort });
    assert.equal(probe.sessionOwnershipProven, true);
    assert.equal(probe.isolationEnforced, false); // honest live fact
    assert.equal(probe.snapshotMaterialized, true);

    const open = await oct.driver.openPhase({ phaseId: "p1", idempotencyKey: "k-open", hostPort });
    assert.ok(open.batchId);

    const launched = await oct.driver.launchGroup({
      batchId: open.batchId,
      effectKey: "eff-1",
      orderedSeats: [{ seatId: "c1", target: "codex", goal: "Work 1" }],
      hostPort,
    });
    assert.equal(launched.admissions.length, 1);
    assert.equal(launched.admissions[0].admitted, true);

    // Fault: deduplicated=true on fresh seat rejected by admission check
    const dedupMcp = createFakeOctopusMcp({ fault: "dedup-fresh-seat" });
    const j2 = new runtime.HostOperationJournal({ stateRoot: tmp, scopeKind: "run", scopeId: "r-oct-2" });
    j2.init({ adapterId: "octopus", route: "attached_mcp", command: "dispatch.start" });
    const hp2 = runtime.createJournaledHostPort({ journal: j2, projectRoot: tmp, inProcessMcp: dedupMcp });
    const dedupLaunch = await oct.driver.launchGroup({
      batchId: "batch_dup",
      effectKey: "eff-2",
      orderedSeats: [{ seatId: "c1", target: "codex", goal: "Work 1" }],
      hostPort: hp2,
    });
    const admCheck = runtime.verifyAdmission({ freshSeat: true }, dedupLaunch.admissions[0]);
    assert.equal(admCheck.ok, false);
    assert.equal(admCheck.code, "ADMISSION_MISMATCH");

    // Setup catalog via MCP list_peers (opaque modelPolicy)
    const cat = await oct.driver.setup.fetchCatalog({ projectRoot: tmp, route: "attached_mcp", hostPort });
    assert.equal(cat.peers.codex.modelPolicy, "opaque");
    assert.equal(cat.peers.codex.vendor, "openai");

    // Native artifact verification via read_delegated_artifact SHA-256
    const art = await oct.driver.collectArtifacts({
      seatId: "c1",
      taskId: launched.admissions[0].taskId,
      artifactPath: "report.md",
      hostPort,
    });
    assert.equal(art.ok, true);
    assert.equal(
      art.sha256,
      crypto.createHash("sha256").update(art.content).digest("hex")
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("U10-1: real SE driver verifies flags against fake CLI, enforces explicit authorization & placement gate, and reconciles uncertain launch", async () => {
  const fakeSeBin = path.join(REPO_ROOT, "tests", "fakes", "se", "fake-se.mjs");
  assert.equal(fs.existsSync(fakeSeBin), true, "tests/fakes/se/fake-se.mjs must exist");

  const se = await runtime.loadAdapter(REPO_ROOT, "se");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u10-se-"));
  try {
    const workDir = path.join(tmp, "proj");
    const runDir = path.join(tmp, "ext-run-state");
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });

    const journal = new runtime.HostOperationJournal({ stateRoot: runDir, scopeKind: "run", scopeId: "r-se-1" });
    journal.init({ adapterId: "se", route: "host_cli", command: "dispatch.start" });
    const hostPort = runtime.createJournaledHostPort({
      journal,
      projectRoot: workDir,
      hostProcessEnv: se.manifest.hostProcessEnv,
      sourceEnv: { ...process.env, RENACIMIENTO_SE_BIN: fakeSeBin, SUPER_ENGINEERING_TERMINAL_ID: "t-1" },
    });

    const probe = await se.driver.probeRuntime({ workspaceRoot: workDir, route: "host_cli", hostPort, seBin: fakeSeBin });
    assert.equal(probe.sessionOwnershipProven, true);
    assert.equal(probe.flagsVerified, true);

    // Missing explicit authorization -> HOST_AUTHORIZATION_REQUIRED
    const noAuth = await se.driver.launchGroup({
      effectKey: "eff-se-0",
      orderedSeats: [{ seatId: "s1", provider: "codex", model: "m1" }],
      placement: "shared",
      runStorageDir: runDir,
      worktree: workDir,
      hostPort,
      seBin: fakeSeBin,
    });
    assert.equal(noAuth.status, "BLOCKED");
    assert.equal(noAuth.code, "HOST_AUTHORIZATION_REQUIRED");

    // Multi-seat independent placement on a single worktree -> PLACEMENT_UNVERIFIED (never prompt cd!)
    const badPlacement = await se.driver.launchGroup({
      effectKey: "eff-se-1",
      orderedSeats: [
        { seatId: "s1", provider: "codex", model: "m1" },
        { seatId: "s2", provider: "devin", model: "m2" },
      ],
      placement: "independent_placed",
      authorization: { kind: "explicit_user_request", quote: "run se team" },
      runStorageDir: runDir,
      worktree: workDir,
      hostPort,
      seBin: fakeSeBin,
    });
    assert.equal(badPlacement.status, "BLOCKED");
    assert.equal(badPlacement.code, "PLACEMENT_UNVERIFIED");

    // Valid shared 2-seat launch with explicit authorization -> succeeds with external report files
    const good = await se.driver.launchGroup({
      effectKey: "eff-se-2",
      orderedSeats: [
        { seatId: "s1", provider: "codex", model: "m1", reasoning: "high" },
        { seatId: "s2", provider: "devin", model: "m2", reasoning: "medium" },
      ],
      placement: "shared",
      authorization: { kind: "explicit_user_request", quote: "run se team" },
      runStorageDir: runDir,
      worktree: workDir,
      hostPort,
      seBin: fakeSeBin,
    });
    assert.equal(good.commandCount, 1);
    assert.equal(good.admissions.length, 2);
    assert.ok(good.admissions[0].reportFile.startsWith(runDir));

    // Setup catalog via `se chat providers --json`
    const cat = await se.driver.setup.fetchCatalog({ projectRoot: workDir, route: "host_cli", hostPort, seBin: fakeSeBin });
    assert.ok(cat.peers.codex.effortLadder.includes("high"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("U9-2: live-calibrated Octopus prepareSource & reconcile match observed Octopus-0D.app MCP schemas", async () => {
  const oct = await runtime.loadAdapter(REPO_ROOT, "octopus");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u9-live-cal-"));
  try {
    const journal = new runtime.HostOperationJournal({ stateRoot: tmp, scopeKind: "run", scopeId: "r-oct-cal" });
    journal.init({ adapterId: "octopus", route: "attached_mcp", command: "dispatch.start" });

    const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
    const liveShapedMcp = {
      async listTools() {
        return { server: "octopus-collab", tools: [] };
      },
      async call({ tool }) {
        if (tool === "prepare_source_snapshot") {
          return {
            snapshot_id: "snap-live-99",
            fingerprint: "deadbeef1234",
            head: "bd5a42fcd716f3f56b451217fd4d5dbab587fcfe",
            staged_patch_sha256: "1111111111111111111111111111111111111111111111111111111111111111",
            unstaged_patch_sha256: EMPTY_SHA256,
            untracked_file_count: 0,
            untracked_bytes: 0,
            include_uncommitted: true,
            snapshot_storage: "in_run_host_memory_private_temp_store",
            read_only_enforcement: "worktree_copy_with_agent_plan_mode",
          };
        }
        if (tool === "await_events") {
          return {
            cursor: 2850,
            events: [
              {
                event_id: "evt_2850_1",
                seq: 2850,
                kind: "report",
                state: "delivered",
                thread_id: "t_100",
                task_id: "task_100",
                delivery_id: "dlv_100",
                payload: {
                  message: "Review complete.",
                  status: "agreed",
                  outcome: "agreed",
                  summary: "Done",
                  artifacts: ["docs/a.md"],
                  modified_files: [],
                  delivery_id: "dlv_100",
                  exit_reason: "agreed",
                },
              },
              {
                event_id: "evt_2851_2",
                seq: 2851,
                kind: "report",
                state: "recorded",
                thread_id: "t_101",
                task_id: "task_101",
                delivery_id: "dlv_101",
                payload: {
                  message: "Need clarification?",
                  status: "needs_input",
                  outcome: "needs_input",
                  delivery_id: "dlv_101",
                },
              },
            ],
          };
        }
        return { ok: true };
      },
    };

    const hostPort = runtime.createJournaledHostPort({ journal, projectRoot: tmp, inProcessMcp: liveShapedMcp });
    const src = await oct.driver.prepareSource({ gitRoot: tmp, headSha: "000", sourceDigest: "x", hostPort });
    assert.equal(src.ok, true);
    assert.equal(src.snapshotId, "snap-live-99");
    assert.equal(src.headSha, "bd5a42fcd716f3f56b451217fd4d5dbab587fcfe");
    assert.equal(src.sourceDigest, "deadbeef1234");
    assert.equal(src.scope, "dirty_working_tree");
    assert.equal(src.readOnlyEnforcement, "worktree_copy_with_agent_plan_mode");

    const obs = await oct.driver.reconcile({ taskIds: ["task_100", "task_101"], hostPort });
    assert.equal(obs.length, 2);
    assert.equal(obs[0].taskId, "task_100");
    assert.equal(obs[0].threadId, "t_100");
    assert.equal(obs[0].deliveryId, "dlv_100");
    assert.equal(obs[0].nativeStatus, "done");
    assert.deepEqual(obs[0].artifacts, ["docs/a.md"]);
    assert.equal(obs[1].taskId, "task_101");
    assert.equal(obs[1].nativeStatus, "needs_input");
    assert.ok(obs[1].pendingRequest);
    assert.equal(obs[1].pendingRequest.nativeRequestId, "dlv_101");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("U9-3: setup plan --op preserves pinned --project and --plan across Octopus exit-10 relay resume", async () => {
  const { spawnSync } = await import("node:child_process");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u9-setup-resume-"));
  try {
    const proj = path.join(tmp, "my-proj");
    const planFile = path.join(tmp, "out-plan.json");
    fs.mkdirSync(proj, { recursive: true });
    const env = {
      ...process.env,
      RENACIMIENTO_STATE_HOME: path.join(tmp, "state"),
      RENACIMIENTO_DATA_HOME: path.join(tmp, "data"),
      RENACIMIENTO_CONFIG_HOME: path.join(tmp, "cfg"),
    };
    const r1 = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "bin/renacimiento.mjs"),
        "setup",
        "plan",
        "--adapter",
        "octopus",
        "--scope",
        "project",
        "--project",
        proj,
        "--plan",
        planFile,
        "--json",
      ],
      { cwd: REPO_ROOT, env, encoding: "utf8" }
    );
    assert.equal(r1.status, 10, r1.stdout + r1.stderr);
    const step1 = JSON.parse(r1.stdout);
    const payload = JSON.stringify({
      opId: step1.opId,
      stepId: step1.stepId,
      requestDigest: step1.requestDigest,
      results: {
        [step1.calls[0].callId]: {
          caller_session_id: "sess-1",
          available_agents: [{ agent_id: "codex", model_vendor: "openai" }],
        },
      },
    });
    // Resume WITHOUT repeating --project or --plan
    const r2 = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "bin/renacimiento.mjs"), "setup", "plan", "--op", step1.opId, "--results", "-", "--json"],
      { cwd: REPO_ROOT, env, input: payload, encoding: "utf8" }
    );
    assert.equal(r2.status, 0, r2.stdout + r2.stderr);
    const plan = JSON.parse(r2.stdout);
    assert.equal(plan.canonicalProjectPath, fs.realpathSync(proj));
    assert.equal(plan.targetPath, path.join(proj, ".renacimiento", "roles.octopus.json"));
    assert.equal(fs.existsSync(planFile), true, "pinned --plan output file must be written on relay resume");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("U10-2: live-calibrated SE driver parses api=46 envelopes (chat providers, team run/list/status, agent stop) and canonicalizes worktree", async () => {
  const fakeSeBin = path.join(REPO_ROOT, "tests", "fakes", "se", "fake-se.mjs");
  const se = await runtime.loadAdapter(REPO_ROOT, "se");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u10-live-cal-"));
  try {
    const realWorkDir = path.join(tmp, "real-proj");
    const linkWorkDir = path.join(tmp, "link-proj");
    const runDir = path.join(tmp, "ext-run");
    fs.mkdirSync(realWorkDir, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    fs.symlinkSync(realWorkDir, linkWorkDir);

    const journal = new runtime.HostOperationJournal({ stateRoot: runDir, scopeKind: "run", scopeId: "r-se-cal" });
    journal.init({ adapterId: "se", route: "host_cli", command: "dispatch.start" });
    const hostPort = runtime.createJournaledHostPort({
      journal,
      projectRoot: realWorkDir,
      hostProcessEnv: se.manifest.hostProcessEnv,
      sourceEnv: { ...process.env, RENACIMIENTO_SE_BIN: fakeSeBin },
    });

    // fetchCatalog: skips enabled=false, reads provider_key, object models[].id, and supported_reasoning_efforts
    const cat = await se.driver.setup.fetchCatalog({ projectRoot: realWorkDir, hostPort, seBin: fakeSeBin });
    assert.deepEqual(Object.keys(cat.peers).sort(), ["codex", "devin"]);
    assert.deepEqual(cat.peers.codex.models, ["m1", "m2"]);
    assert.equal(cat.peers.disabled_provider, undefined);

    // launchGroup via symlink path -> canonicalized via realpathSync, parses response.run.roles[].stable_target_id
    const launched = await se.driver.launchGroup({
      effectKey: "eff-cal-1",
      orderedSeats: [{ seatId: "s1", provider: "codex", model: "m1", reasoning: "high" }],
      placement: "shared",
      authorization: { kind: "explicit_user_request", quote: "run se probe" },
      runStorageDir: runDir,
      worktree: linkWorkDir,
      hostPort,
      seBin: fakeSeBin,
    });
    assert.equal(launched.teamId, "team-eff-cal-1");
    assert.equal(launched.admissions[0].taskId, "chat:codex-fake-1");
    assert.equal(launched.admissions[0].workingDirectory, fs.realpathSync(realWorkDir));

    // reconcile via se team status --run --worktree
    const obs = await se.driver.reconcile({
      taskIds: ["chat:codex-fake-1"],
      teamId: launched.teamId,
      workspaceRoot: linkWorkDir,
      hostPort,
      seBin: fakeSeBin,
    });
    assert.equal(obs.length, 1);
    assert.equal(obs[0].seatId, "s1");
    assert.equal(obs[0].taskId, "chat:codex-1");
    assert.equal(obs[0].nativeStatus, "running");

    // cancelSeat via se agent stop --to id:<stable_target_id>
    const cancelled = await se.driver.cancelSeat({
      taskId: "chat:codex-fake-1",
      workspaceRoot: linkWorkDir,
      hostPort,
      seBin: fakeSeBin,
    });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.cancelled, true);

    // reconcileUncertainEffect via se team list --worktree <realpath>
    const jFound = new runtime.HostOperationJournal({ stateRoot: runDir, scopeKind: "run", scopeId: "r-se-found" });
    jFound.init({ adapterId: "se", route: "host_cli", command: "dispatch.resume" });
    const hpFound = runtime.createJournaledHostPort({
      journal: jFound,
      projectRoot: realWorkDir,
      hostProcessEnv: [...se.manifest.hostProcessEnv, "FAKE_FAULT", "FAKE_FOUND_KEY"],
      sourceEnv: { ...process.env, RENACIMIENTO_SE_BIN: fakeSeBin, FAKE_FAULT: "found-key", FAKE_FOUND_KEY: "eff-lost-1" },
    });
    const rec = await se.driver.reconcileUncertainEffect({
      effectKey: "eff-lost-1",
      workspaceRoot: linkWorkDir,
      hostPort: hpFound,
      seBin: fakeSeBin,
    });
    assert.equal(rec.proof, "found");
    assert.equal(rec.team.id, "run-found-1");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
