import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as runtime from "../runtime/index.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("U13-1: T3 Code auto-discovered via T3 MCP server, requires --route for Tier 0 dual routes, enforces exit-2 runId correlation & early Thread <id> capture", async () => {
  // Auto-discovered via qualified T3 internal MCP server (never collides with Octopus delegate_task!)
  const res = runtime.resolveActiveAde({
    repoRoot: REPO_ROOT,
    env: {},
    mcpInventory: {
      state: "reported",
      servers: { "t3-code": ["delegate_task", "t3_thread_launch"] },
    },
  });
  assert.equal(res.status, "RESOLVED");
  assert.equal(res.adapterId, "t3-code");
  assert.equal(res.route, "internal_mcp");

  // Explicit --adapter t3-code WITHOUT --route when zero Tier-1 matches -> AMBIGUOUS_ACTIVE_ADE!
  const amb = runtime.resolveActiveAde({
    repoRoot: REPO_ROOT,
    explicitAdapter: "t3-code",
    env: {},
    mcpInventory: { state: "none", servers: {} },
  });
  assert.equal(amb.status, "BLOCKED");
  assert.equal(amb.code, "AMBIGUOUS_ACTIVE_ADE");

  // Explicit --adapter t3-code --route host_cli succeeds
  const cliRoute = runtime.resolveActiveAde({
    repoRoot: REPO_ROOT,
    explicitAdapter: "t3-code",
    explicitRoute: "host_cli",
    env: {},
    mcpInventory: { state: "none", servers: {} },
  });
  assert.equal(cliRoute.status, "RESOLVED");
  assert.equal(cliRoute.route, "host_cli");

  const t3 = await runtime.loadAdapter(REPO_ROOT, "t3-code");
  const fakeT3Bin = path.join(REPO_ROOT, "tests", "fakes", "t3-code", "fake-t3.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u13-t3-"));
  try {
    const workDir = path.join(tmp, "proj");
    fs.mkdirSync(workDir, { recursive: true });
    const journal = new runtime.HostOperationJournal({ stateRoot: path.join(tmp, "state"), scopeKind: "run", scopeId: "r-t3-1" });
    journal.init({ adapterId: "t3-code", route: "host_cli", command: "dispatch.start" });
    const hostPort = runtime.createJournaledHostPort({
      journal,
      projectRoot: workDir,
      hostProcessEnv: t3.manifest.hostProcessEnv,
      sourceEnv: { ...process.env, FAKE_FAULT: "stale-exit-2" },
    });

    // Exit 2 with pending request owned by an EARLIER run -> UNCORRELATED_WAIT (never blindly answers!)
    const staleWait = await t3.driver.launchGroup({
      effectKey: "eff-t3-1",
      orderedSeats: [{ seatId: "s1", goal: "Check" }],
      route: "host_cli",
      workspaceRoot: workDir,
      hostPort,
      t3Bin: fakeT3Bin,
    });
    assert.equal(staleWait.admissions[0].status, "BLOCKED");
    assert.equal(staleWait.admissions[0].code, "UNCORRELATED_WAIT");
    assert.equal(staleWait.admissions[0].earlyThreadId, "thr-t3-99");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
