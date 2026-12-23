import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as runtime from "../runtime/index.mjs";
import { installDistribution } from "../distribution/runner.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("U11-1: Orca auto-discovered by resolveActiveAde, drives 4-slot queue, rejects --effort without --model, and renders v2 orca-plugin.json via --attach", async () => {
  // Auto-discovered by pure declarative resolveActiveAde with ZERO core edits!
  const res = runtime.resolveActiveAde({
    repoRoot: REPO_ROOT,
    env: { ORCA_CLI_COMMAND: "/usr/local/bin/orca-ide" },
    mcpInventory: { state: "none", servers: {} },
  });
  assert.equal(res.status, "RESOLVED");
  assert.equal(res.adapterId, "orca");
  assert.equal(res.route, "host_cli");

  const fakeOrcaBin = path.join(REPO_ROOT, "tests", "fakes", "orca", "fake-orca.mjs");
  const orca = await runtime.loadAdapter(REPO_ROOT, "orca");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u11-orca-"));
  try {
    const workDir = path.join(tmp, "proj");
    fs.mkdirSync(workDir, { recursive: true });
    const journal = new runtime.HostOperationJournal({ stateRoot: path.join(tmp, "state"), scopeKind: "run", scopeId: "r-orca-1" });
    journal.init({ adapterId: "orca", route: "host_cli", command: "dispatch.start" });
    const hostPort = runtime.createJournaledHostPort({
      journal,
      projectRoot: workDir,
      hostProcessEnv: orca.manifest.hostProcessEnv,
      sourceEnv: { ...process.env, ORCA_CLI_COMMAND: fakeOrcaBin },
    });

    const probe = await orca.driver.probeRuntime({ workspaceRoot: workDir, hostPort, orcaBin: fakeOrcaBin });
    assert.equal(probe.sessionOwnershipProven, true);
    assert.equal(probe.maxConcurrentWindow, 4);

    // Rejects --effort without --model
    const badEffort = await orca.driver.launchGroup({
      effectKey: "eff-orca-bad",
      orderedSeats: [{ seatId: "s1", effort: "high" }],
      hostPort,
      orcaBin: fakeOrcaBin,
      workspaceRoot: workDir,
    });
    assert.equal(badEffort.status, "BLOCKED");
    assert.equal(badEffort.code, "INVALID_ROLE_CONFIG");

    // 6-seat launch respects 4-slot policy window cleanly
    const seats = Array.from({ length: 6 }, (_, i) => ({
      seatId: `s${i + 1}`,
      model: "m1",
      effort: "medium",
      goal: `Task ${i + 1}`,
    }));
    const launch = await orca.driver.launchGroup({
      effectKey: "eff-orca-6",
      orderedSeats: seats,
      hostPort,
      orcaBin: fakeOrcaBin,
      workspaceRoot: workDir,
    });
    assert.equal(launch.admissions.length, 4);
    assert.equal(launch.queuedSeatIds.length, 2);

    // Unified install + --attach orca renders valid manifestVersion 2 orca-plugin.json without duplicating 59 skills!
    const targetDir = path.join(tmp, "skills-root");
    const dataRoot = path.join(tmp, "data");
    const inst = await installDistribution({
      repoRoot: REPO_ROOT,
      targetDir,
      dataRoot,
      prefix: "rn-",
      attach: ["orca"],
    });
    assert.equal(inst.status, "INSTALLED");
    assert.equal(inst.skillCount, 59);
    assert.ok(inst.warnings.includes("INSTALLED_PENDING_APPROVAL"));
    const pluginManifestPath = path.join(inst.attachments[0].pluginDir, "orca-plugin.json");
    const pluginManifest = JSON.parse(fs.readFileSync(pluginManifestPath, "utf8"));
    assert.equal(pluginManifest.manifestVersion, 2);
    assert.equal(pluginManifest.execution, "trusted-worker");
    assert.deepEqual(pluginManifest.contributes.skills, []);
    assert.equal("capabilities" in pluginManifest, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
