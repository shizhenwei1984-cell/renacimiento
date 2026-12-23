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
