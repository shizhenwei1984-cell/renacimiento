import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import * as runtime from "../runtime/index.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("U1-1: package.json has ESM module, bin, Node >=20, and zero third-party dependencies", () => {
  const pkgPath = path.join(REPO_ROOT, "package.json");
  assert.equal(fs.existsSync(pkgPath), true, "package.json must exist");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  assert.equal(pkg.type, "module");
  assert.equal(pkg.bin?.renacimiento, "./bin/renacimiento.mjs");
  assert.equal(pkg.engines?.node, ">=20.0.0");
  assert.deepEqual(pkg.dependencies ?? {}, {});
});

test("U1-2: runtime/codes.mjs exports canonical code catalog with exact exit codes", async () => {
  const codes = await import("../runtime/codes.mjs");
  assert.equal(codes.getCodeMeta("ADE_UNRESOLVED").cliExit, 3);
  assert.equal(codes.getCodeMeta("SESSION_SIGNALS_INCOMPLETE").cliExit, 3);
  assert.equal(codes.getCodeMeta("AMBIGUOUS_ACTIVE_ADE").cliExit, 3);
  assert.equal(codes.getCodeMeta("ADAPTER_MISMATCH").cliExit, 3);
  assert.equal(codes.getCodeMeta("ADAPTER_NOT_FOUND").cliExit, 3);
  assert.equal(codes.getCodeMeta("BUNDLE_PIN_UNAVAILABLE").cliExit, 3);
  assert.equal(codes.getCodeMeta("SERVER_VISIBILITY_UNPROVEN").cliExit, 3);
  assert.equal(codes.getCodeMeta("REPORT_MISSING").cliExit, 1);
  assert.equal(codes.getCodeMeta("SETTLED_ISSUES").cliExit, 7);
  assert.equal(codes.getCodeMeta("SETTLED_INCOMPLETE").cliExit, 7);
  assert.equal(codes.getCodeMeta("HOST_CALL_PENDING").cliExit, 10);
  assert.equal(codes.getCodeMeta("HUMAN_RESPONSE_REQUIRED").cliExit, 12);
  assert.equal(codes.getCodeMeta("PROJECT_TARGET_NOT_IGNORED").cliExit, 4);
  assert.equal(codes.getCodeMeta("VISIBILITY_UNKNOWN").cliExit, 0);
  assert.equal(codes.getCodeMeta("NON_EXISTENT_CODE"), null);
});

test("U1-3: adapter.schema.json v2 uses server_verified and rejects secret env keys & overlapping rules", () => {
  const schema = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "contracts/adapter.schema.json"), "utf8")
  );
  assert.equal(schema.properties.schemaVersion.const, 2);
  assert.deepEqual(schema.properties.distributionMode.enum, [
    "pointer_stub",
    "owned_tree",
    "native_plugin",
    "server_verified",
  ]);
  assert.ok(schema.properties.detection, "schema must define detection");
  assert.ok(schema.properties.hostProcessEnv, "schema must define hostProcessEnv");
  assert.ok(schema.properties.harnessRoots, "schema must define harnessRoots");

  // Secret-like env key rejected
  const badSecret = {
    schemaVersion: 2,
    id: "foo",
    displayName: "Foo",
    version: "0.1.0",
    defaultPrefix: "foo-",
    driverEntry: "./driver.mjs",
    distributionMode: "server_verified",
    allowUserDefaultRoles: true,
    setupSkill: "./skills/setup/SKILL.md",
    docs: { dispatch: "./docs/d.md", roleConfig: "./docs/r.md", runtime: "./docs/t.md" },
    detection: {
      rules: [{ route: "cli", tier: "session_env", envPresent: ["FOO_API_TOKEN"], autoBindAllowed: true }],
    },
  };
  const errs = runtime.validateAdapterManifest(badSecret, "foo");
  assert.ok(errs.some((e) => /secret/i.test(e)), `expected secret key error, got: ${errs}`);

  // Bare delegate_task without mcpServer rejected
  const badTool = structuredClone(badSecret);
  badTool.detection.rules = [
    { route: "mcp", tier: "session_mcp", mcpRequiredTools: ["delegate_task"], autoBindAllowed: true },
  ];
  const toolErrs = runtime.validateAdapterManifest(badTool, "foo");
  assert.ok(toolErrs.some((e) => /delegate_task|ambiguous|server/i.test(e)), `got: ${toolErrs}`);

  // Overlapping rules across two distinct adapters rejected
  assert.equal(typeof runtime.validateCrossAdapterDetection, "function");
  const a = structuredClone(badSecret);
  a.detection.rules = [{ route: "cli", tier: "session_env", envPresent: ["SHARED_MARKER"], autoBindAllowed: true }];
  const b = structuredClone(badSecret);
  b.id = "bar";
  b.detection.rules = [{ route: "cli", tier: "session_env", envPresent: ["SHARED_MARKER"], autoBindAllowed: true }];
  const overlapErrs = runtime.validateCrossAdapterDetection([a, b]);
  assert.ok(overlapErrs.length > 0, "expected overlap error between foo and bar");
});

test("U1-4: B14 lazy discoverManifests + loadAdapter isolates a broken sibling adapter", async () => {
  assert.equal(typeof runtime.discoverManifests, "function");
  assert.equal(typeof runtime.loadAdapter, "function");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u1-b14-"));
  try {
    const goodDir = path.join(tmp, "adapters", "good");
    const brokenDir = path.join(tmp, "adapters", "broken");
    fs.mkdirSync(path.join(goodDir, "docs"), { recursive: true });
    fs.mkdirSync(path.join(goodDir, "skills", "setup"), { recursive: true });
    fs.mkdirSync(path.join(brokenDir, "docs"), { recursive: true });
    fs.mkdirSync(path.join(brokenDir, "skills", "setup"), { recursive: true });

    const baseManifest = (id) => ({
      schemaVersion: 2,
      id,
      displayName: id,
      version: "0.1.0",
      defaultPrefix: `${id}-`,
      driverEntry: "./driver.mjs",
      distributionMode: "pointer_stub",
      allowUserDefaultRoles: false,
      setupSkill: "./skills/setup/SKILL.md",
      docs: { dispatch: "./docs/d.md", roleConfig: "./docs/r.md", runtime: "./docs/t.md" },
      detection: { rules: [] },
    });

    for (const [dir, id] of [[goodDir, "good"], [brokenDir, "broken"]]) {
      fs.writeFileSync(path.join(dir, "adapter.json"), JSON.stringify(baseManifest(id)));
      fs.writeFileSync(path.join(dir, "docs/d.md"), "# d\n");
      fs.writeFileSync(path.join(dir, "docs/r.md"), "# r\n");
      fs.writeFileSync(path.join(dir, "docs/t.md"), "# t\n");
      fs.writeFileSync(path.join(dir, "skills/setup/SKILL.md"), "---\nname: setup\ndescription: s\n---\n");
    }
    fs.writeFileSync(path.join(goodDir, "driver.mjs"), `export function createDriver() { return { id: "good" }; }\n`);
    fs.writeFileSync(path.join(brokenDir, "driver.mjs"), `throw new Error("BROKEN_AT_IMPORT");\n`);

    const discovered = runtime.discoverManifests(tmp);
    assert.equal(discovered.manifests.has("good"), true);
    assert.equal(discovered.manifests.has("broken"), true);

    // Loading healthy adapter succeeds without importing broken sibling!
    const loaded = await runtime.loadAdapter(tmp, "good");
    assert.equal(loaded.id, "good");
    assert.equal(loaded.driver.id, "good");

    // Symlink driverEntry escaping adapter dir is refused
    const symDir = path.join(tmp, "adapters", "sym");
    fs.mkdirSync(path.join(symDir, "docs"), { recursive: true });
    fs.mkdirSync(path.join(symDir, "skills", "setup"), { recursive: true });
    const outsideJs = path.join(tmp, "outside.mjs");
    fs.writeFileSync(outsideJs, `export function createDriver() { return { id: "sym" }; }\n`);
    fs.writeFileSync(path.join(symDir, "adapter.json"), JSON.stringify(baseManifest("sym")));
    fs.symlinkSync(outsideJs, path.join(symDir, "driver.mjs"));
    await assert.rejects(() => runtime.loadAdapter(tmp, "sym"), /symlink|contain|escape/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("U1-5: scripts/verify-additive.mjs rejects edits to frozen paths and passes purely additive adapter commits", () => {
  const scriptPath = path.join(REPO_ROOT, "scripts/verify-additive.mjs");
  assert.equal(fs.existsSync(scriptPath), true, "scripts/verify-additive.mjs must exist");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u1-add-"));
  try {
    const git = (...args) =>
      execFileSync("git", args, { cwd: tmp, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");

    for (const d of ["skills", "shared", "contracts", "runtime", "distribution", "cli", "bin", "scripts", "adapters/se"]) {
      fs.mkdirSync(path.join(tmp, d), { recursive: true });
      fs.writeFileSync(path.join(tmp, d, "keep.txt"), "base\n");
    }
    git("add", ".");
    git("commit", "-m", "base");
    git("tag", "slice2-core-freeze");

    // Case A: Purely additive new adapter -> PASS
    fs.mkdirSync(path.join(tmp, "adapters/newade"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "adapters/newade/driver.mjs"), "export const x = 1;\n");
    git("add", ".");
    git("commit", "-m", "add newade");

    const passOut = execFileSync(
      process.execPath,
      [scriptPath, "--repo", tmp, "--base", "slice2-core-freeze", "--adapter", "newade"],
      { encoding: "utf8" }
    );
    assert.match(passOut, /PASS/);

    // Case B: Mutating frozen bin/ -> FAIL
    fs.writeFileSync(path.join(tmp, "bin/keep.txt"), "mutated\n");
    git("add", ".");
    git("commit", "-m", "touch frozen bin");

    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [scriptPath, "--repo", tmp, "--base", "slice2-core-freeze", "--adapter", "newade"],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
        ),
      /frozen|FAIL/i
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
