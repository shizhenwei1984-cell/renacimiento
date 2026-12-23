import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(REPO_ROOT, "bin", "renacimiento.mjs");

function runCli(args, { env = process.env, input = undefined } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: REPO_ROOT,
    env,
    input,
    encoding: "utf8",
  });
}

test("E2E-S2-1: full 5-ADE unified install + attachments (orca,paseo,t3-code) + pinned coexistence + all 5 ADEs resolved via CLI", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-e2e-s2-"));
  try {
    const targetDir = path.join(tmp, "skills-root");
    const dataDir = path.join(tmp, "data");
    const fakeBinDir = path.join(tmp, "host-bins");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakePaseo = path.join(fakeBinDir, "paseo");
    const fakeT3 = path.join(fakeBinDir, "t3");
    fs.copyFileSync(path.join(REPO_ROOT, "tests", "fakes", "paseo", "fake-paseo.mjs"), fakePaseo);
    fs.copyFileSync(path.join(REPO_ROOT, "tests", "fakes", "t3-code", "fake-t3.mjs"), fakeT3);
    fs.chmodSync(fakePaseo, 0o755);
    fs.chmodSync(fakeT3, 0o755);
    const env = {
      PATH: process.env.PATH,
      HOME: tmp,
      RENACIMIENTO_DATA_HOME: dataDir,
      RENACIMIENTO_STATE_HOME: path.join(tmp, "state"),
      RENACIMIENTO_CONFIG_HOME: path.join(tmp, "config"),
      PASEO_SERVER_BIN: fakePaseo,
      T3_SERVER_BIN: fakeT3,
    };

    // 1. Unified install (59 entries, rn- prefix) + attachments for Orca, Paseo, and T3 Code
    const inst = runCli(
      ["install", "--target", targetDir, "--prefix", "rn-", "--attach", "orca,paseo,t3-code", "--json"],
      { env }
    );
    assert.equal(inst.status, 0, inst.stdout + inst.stderr);
    const instObj = JSON.parse(inst.stdout);
    assert.equal(instObj.installMode, "unified");
    assert.equal(instObj.skillCount, 59);
    assert.deepEqual(instObj.includedAdapters, ["octopus", "orca", "paseo", "se", "t3-code"]);
    assert.equal(instObj.attachments.length, 3);
    assert.ok(fs.existsSync(path.join(dataDir, "registrations", "paseo.json")));
    assert.ok(fs.existsSync(path.join(dataDir, "registrations", "t3-code.json")));

    // 2. Coexisting pinned Octopus install (--prefix oct-) succeeds without touching rn-* entries
    const pinned = runCli(
      ["install", "--adapter", "octopus", "--target", targetDir, "--prefix", "oct-", "--json"],
      { env }
    );
    assert.equal(pinned.status, 0, pinned.stdout + pinned.stderr);
    assert.equal(JSON.parse(pinned.stdout).skillCount, 59);
    assert.ok(fs.existsSync(path.join(targetDir, "rn-setup", "SKILL.md")));
    assert.ok(fs.existsSync(path.join(targetDir, "oct-setup", "SKILL.md")));

    // 3. Resolve all 5 real ADEs dynamically via real CLI from the installed bundle CLI!
    const installedCli = path.join(instObj.bundleRoot, "bin", "renacimiento.mjs");
    assert.ok(fs.existsSync(installedCli));

    const resolveCases = [
      {
        name: "octopus",
        args: ["resolve-ade", "--mcp-inventory", "-", "--json"],
        input: JSON.stringify({ "octopus-collab": ["batch_open", "batch_seal", "delegate_task", "list_peers"] }),
        extraEnv: {},
        expected: { adapterId: "octopus", route: "attached_mcp" },
      },
      {
        name: "se",
        args: ["resolve-ade", "--mcp-none", "--json"],
        extraEnv: { SUPER_ENGINEERING_TERMINAL_ID: "term-9" },
        expected: { adapterId: "se", route: "host_cli" },
      },
      {
        name: "orca",
        args: ["resolve-ade", "--mcp-none", "--json"],
        extraEnv: { ORCA_CLI_COMMAND: "/usr/local/bin/orca-ide" },
        expected: { adapterId: "orca", route: "host_cli" },
      },
      {
        name: "paseo",
        args: ["resolve-ade", "--mcp-inventory", "-", "--json"],
        input: JSON.stringify({ "paseo-mcp": ["create_workspace", "create_agent", "list_pending_permissions"] }),
        extraEnv: {},
        expected: { adapterId: "paseo", route: "attached_mcp" },
      },
      {
        name: "t3-code",
        args: ["resolve-ade", "--mcp-inventory", "-", "--json"],
        input: JSON.stringify({ "t3-code": ["delegate_task", "t3_thread_launch"] }),
        extraEnv: {},
        expected: { adapterId: "t3-code", route: "internal_mcp" },
      },
    ];

    for (const c of resolveCases) {
      const r = spawnSync(process.execPath, [installedCli, ...c.args], {
        cwd: tmp,
        env: { ...env, ...c.extraEnv },
        input: c.input,
        encoding: "utf8",
      });
      assert.equal(r.status, 0, `${c.name}: ${r.stdout}${r.stderr}`);
      const out = JSON.parse(r.stdout);
      assert.equal(out.adapterId, c.expected.adapterId);
      assert.equal(out.route, c.expected.route);
    }

    // 4. Pack standalone offline bundle & verify doctor + uninstall
    const packOut = path.join(tmp, "packed-bundle");
    const packed = runCli(["pack", "--out", packOut, "--json"], { env });
    assert.equal(packed.status, 0, packed.stdout + packed.stderr);
    assert.ok(fs.existsSync(path.join(packOut, "bundle-manifest.json")));

    const docUnified = runCli(["doctor", "--target", targetDir, "--prefix", "rn-", "--json"], { env });
    assert.equal(docUnified.status, 0, docUnified.stdout + docUnified.stderr);
    assert.equal(JSON.parse(docUnified.stdout).ok, true);

    const unUnified = runCli(["uninstall", "--target", targetDir, "--prefix", "rn-", "--json"], { env });
    assert.equal(unUnified.status, 0, unUnified.stdout + unUnified.stderr);
    assert.equal(fs.existsSync(path.join(targetDir, "rn-setup")), false);
    assert.equal(fs.existsSync(path.join(targetDir, "oct-setup")), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
