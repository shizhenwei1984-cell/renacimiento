import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import * as runtime from "../runtime/index.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("U8-1: B12 deep trust-ceiling check rejects nested options.permission, unknown cardinalities, and unadvertised efforts", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u8-b12-"));
  try {
    // Nested options.permission: "full" inside a role binding must be rejected
    const nestedBad = path.join(tmp, "nested.json");
    fs.writeFileSync(
      nestedBad,
      JSON.stringify({
        schemaVersion: 1,
        adapterId: "se",
        budget: "medium",
        roles: {
          worker: {
            cardinality: "scalar",
            binding: { kind: "explicit", target: { peer: "codex" }, model: "m1", options: { permission: "full" } },
          },
        },
      })
    );
    const resNested = runtime.resolveRoleConfig({
      adapter: { id: "se", allowUserDefaultRoles: true },
      explicitPath: nestedBad,
    });
    assert.equal(resNested.status, "BLOCKED");
    assert.equal(resNested.code, "TRUST_EXPANSION_FORBIDDEN");

    // Unknown cardinality rejected
    const badCard = path.join(tmp, "card.json");
    fs.writeFileSync(
      badCard,
      JSON.stringify({
        schemaVersion: 1,
        adapterId: "se",
        budget: "medium",
        roles: { worker: { cardinality: "weird_kind", binding: { kind: "inherit_parent" } } },
      })
    );
    const resCard = runtime.resolveRoleConfig({
      adapter: { id: "se", allowUserDefaultRoles: true },
      explicitPath: badCard,
    });
    assert.equal(resCard.status, "BLOCKED");
    assert.equal(resCard.code, "INVALID_ROLE_CONFIG");

    // Unadvertised effort fails with ROLE_OPTION_STALE when catalog advertises a ladder
    const stalePlan = runtime.planRoleBindings({
      config: {
        schemaVersion: 1,
        adapterId: "se",
        budget: "large",
        roles: {
          worker: {
            cardinality: "scalar",
            binding: { kind: "explicit", target: { peer: "codex" }, model: "m1", options: { effort: "ultra_fake" } },
          },
        },
      },
      advertisedCatalog: { codex: { vendor: "openai", effortLadder: ["low", "medium", "high"] } },
      parentVendor: "anthropic",
    });
    assert.equal(stalePlan.status, "BLOCKED");
    assert.equal(stalePlan.code, "ROLE_OPTION_STALE");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("U8-2: setup plan -> apply --expect CAS check, Octopus project-only enforcement, and concurrent edit refusal via real CLI", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u8-setup-"));
  try {
    const project = path.join(tmp, "proj");
    fs.mkdirSync(project, { recursive: true });
    const env = {
      ...process.env,
      RENACIMIENTO_CONFIG_HOME: path.join(tmp, "cfg"),
      RENACIMIENTO_STATE_HOME: path.join(tmp, "state"),
      RENACIMIENTO_SE_BIN: path.join(REPO_ROOT, "tests", "fakes", "se", "fake-se.mjs"),
    };

    // Octopus refuses --scope user (project-only invariant!)
    const octUser = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "bin/renacimiento.mjs"),
        "setup",
        "plan",
        "--adapter",
        "octopus",
        "--scope",
        "user",
        "--project",
        project,
        "--json",
      ],
      { cwd: REPO_ROOT, env, encoding: "utf8" }
    );
    assert.equal(octUser.status, 3, octUser.stdout + octUser.stderr);
    assert.equal(JSON.parse(octUser.stdout).code, "INVALID_ROLE_CONFIG");

    // Generate plan for SE project scope
    const planFile = path.join(tmp, "plan.json");
    const planRun = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "bin/renacimiento.mjs"),
        "setup",
        "plan",
        "--adapter",
        "se",
        "--scope",
        "project",
        "--project",
        project,
        "--plan",
        planFile,
        "--json",
      ],
      { cwd: REPO_ROOT, env, encoding: "utf8" }
    );
    assert.equal(planRun.status, 0, planRun.stdout + planRun.stderr);
    const planObj = JSON.parse(planRun.stdout);
    assert.ok(planObj.planDigest);

    // Apply with wrong digest -> PLAN_DIGEST_MISMATCH (exit 3)
    const badApply = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "bin/renacimiento.mjs"),
        "setup",
        "apply",
        "--plan",
        planFile,
        "--expect",
        "sha256:wrong",
        "--json",
      ],
      { cwd: REPO_ROOT, env, encoding: "utf8" }
    );
    assert.equal(badApply.status, 3);
    assert.equal(JSON.parse(badApply.stdout).code, "PLAN_DIGEST_MISMATCH");

    // Apply with exact digest -> writes config & trusts it atomically
    const goodApply = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "bin/renacimiento.mjs"),
        "setup",
        "apply",
        "--plan",
        planFile,
        "--expect",
        planObj.planDigest,
        "--json",
      ],
      { cwd: REPO_ROOT, env, encoding: "utf8" }
    );
    assert.equal(goodApply.status, 0, goodApply.stdout + goodApply.stderr);
    const cfgPath = path.join(project, ".renacimiento", "roles.se.json");
    assert.ok(fs.existsSync(cfgPath));

    // Re-applying stale plan after target exists -> CONFIG_CHANGED (exit 3)
    const staleApply = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "bin/renacimiento.mjs"),
        "setup",
        "apply",
        "--plan",
        planFile,
        "--expect",
        planObj.planDigest,
        "--json",
      ],
      { cwd: REPO_ROOT, env, encoding: "utf8" }
    );
    assert.equal(staleApply.status, 3);
    assert.equal(JSON.parse(staleApply.stdout).code, "CONFIG_CHANGED");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
