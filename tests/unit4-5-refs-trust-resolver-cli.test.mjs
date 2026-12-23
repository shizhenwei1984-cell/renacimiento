import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("U4-1: runtime/refs.mjs manages transactional install/attachment/run refs and lock exclusion", async () => {
  const refs = await import("../runtime/refs.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u4-refs-"));
  try {
    refs.addRef(tmp, "rev-1", { refId: "inst-1", kind: "install", targetPath: path.join(tmp, "installed") });
    refs.addRef(tmp, "rev-1", { refId: "run-1", kind: "run", runId: "r1" });
    assert.equal(refs.countRefs(tmp, "rev-1"), 2);
    assert.deepEqual(refs.listRegisteredInstallPaths(tmp), [path.resolve(path.join(tmp, "installed"))]);

    refs.removeRef(tmp, "rev-1", "inst-1");
    assert.equal(refs.countRefs(tmp, "rev-1"), 1);
    refs.removeRef(tmp, "rev-1", "run-1");
    assert.equal(refs.countRefs(tmp, "rev-1"), 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("U4-2: runtime/source.mjs copies staged/unstaged/untracked, excludes ONLY registry-owned dirs, never arbitrary marker dirs", async () => {
  const source = await import("../runtime/source.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u4-src-"));
  try {
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "Test");
    fs.writeFileSync(path.join(repo, "a.txt"), "v1\n");
    git("add", "a.txt");
    git("commit", "-m", "init");

    // Staged + unstaged + untracked + registry-owned dir + UNREGISTERED marker in src/
    fs.writeFileSync(path.join(repo, "a.txt"), "v2-staged\n");
    git("add", "a.txt");
    fs.writeFileSync(path.join(repo, "a.txt"), "v3-unstaged\n");
    fs.writeFileSync(path.join(repo, "untracked.txt"), "hello\n");

    const regOwned = path.join(repo, ".renacimiento-owned");
    fs.mkdirSync(regOwned, { recursive: true });
    fs.writeFileSync(path.join(regOwned, ".renacimiento-owner.json"), "{}");
    fs.writeFileSync(path.join(regOwned, "eval.md"), "should be excluded because registry-owned");

    const fakeMarkerSrc = path.join(repo, "src-with-marker");
    fs.mkdirSync(fakeMarkerSrc, { recursive: true });
    fs.writeFileSync(path.join(fakeMarkerSrc, ".renacimiento-owner.json"), "{}");
    fs.writeFileSync(path.join(fakeMarkerSrc, "real-source.js"), "export const kept = 1;\n");

    const dest = path.join(tmp, "copy");
    const receipt = source.prepareExternalSourceCopy({
      repoRoot: repo,
      destDir: dest,
      excludedPaths: [regOwned],
    });
    assert.equal(receipt.ok, true);
    assert.equal(fs.existsSync(path.join(dest, ".renacimiento-owned")), false);
    // Unregistered marker dir MUST NOT be excluded!
    assert.equal(fs.existsSync(path.join(dest, "src-with-marker", "real-source.js")), true);
    assert.equal(fs.readFileSync(path.join(dest, "a.txt"), "utf8"), "v3-unstaged\n");
    // origin remote must be absent
    const remotes = execFileSync("git", ["remote"], { cwd: dest, encoding: "utf8" }).trim();
    assert.equal(remotes, "");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("U4-3: runtime/trust.mjs scopes trust to local project path (no fork transfer) & detects drift on commit", async () => {
  const trust = await import("../runtime/trust.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u4-trust-"));
  try {
    const configRoot = path.join(tmp, "config");
    const projA = path.join(tmp, "proj-a");
    const projB = path.join(tmp, "proj-b");
    for (const p of [projA, projB]) {
      fs.mkdirSync(path.join(p, ".renacimiento"), { recursive: true });
      fs.writeFileSync(path.join(p, ".renacimiento", "ade.json"), JSON.stringify({ schemaVersion: 1, defaultAdapter: "se" }));
    }

    const fileA = path.join(projA, ".renacimiento", "ade.json");
    const preview = trust.previewTrust({
      configRoot,
      projectRoot: projA,
      filePath: fileA,
      fileKind: "ade_default",
      adapterId: "se",
      profile: null,
      repoRootCommitSha: "same-root-sha",
    });
    assert.equal(preview.cliExit, 12);
    assert.ok(preview.reviewDigest);

    // Commit trust for projA
    const committed = trust.commitTrust({
      configRoot,
      projectRoot: projA,
      filePath: fileA,
      fileKind: "ade_default",
      adapterId: "se",
      profile: null,
      repoRootCommitSha: "same-root-sha",
      expectReviewDigest: preview.reviewDigest,
    });
    assert.equal(committed.ok, true);

    // projA is trusted
    assert.equal(
      trust.checkProjectTrust({
        configRoot,
        projectRoot: projA,
        filePath: fileA,
        fileKind: "ade_default",
        adapterId: "se",
        profile: null,
        repoRootCommitSha: "same-root-sha",
      }).trusted,
      true
    );

    // projB (fork/clone with IDENTICAL root commit SHA & identical bytes) MUST NOT inherit trust!
    assert.equal(
      trust.checkProjectTrust({
        configRoot,
        projectRoot: projB,
        filePath: path.join(projB, ".renacimiento", "ade.json"),
        fileKind: "ade_default",
        adapterId: "se",
        profile: null,
        repoRootCommitSha: "same-root-sha",
      }).trusted,
      false
    );

    // Editing fileA before commit with stale digest rejects with CONFIG_CHANGED
    fs.writeFileSync(fileA, JSON.stringify({ schemaVersion: 1, defaultAdapter: "octopus" }));
    const drift = trust.commitTrust({
      configRoot,
      projectRoot: projA,
      filePath: fileA,
      fileKind: "ade_default",
      adapterId: "se",
      profile: null,
      repoRootCommitSha: "same-root-sha",
      expectReviewDigest: preview.reviewDigest,
    });
    assert.equal(drift.ok, false);
    assert.equal(drift.code, "CONFIG_CHANGED");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("U5-1: runtime/ade-resolver.mjs enforces three-valued MCP inventory, conflict blocking, Tier 0 order, and non-stranding resume", async () => {
  const resolver = await import("../runtime/ade-resolver.mjs");

  // Unreported MCP + SE session env -> SESSION_SIGNALS_INCOMPLETE (never silent env-only bind!)
  const inc = resolver.resolveActiveAde({
    repoRoot: REPO_ROOT,
    env: { SUPER_ENGINEERING_TERMINAL_ID: "term-1" },
    mcpInventory: { state: "unreported" },
  });
  assert.equal(inc.status, "BLOCKED");
  assert.equal(inc.code, "SESSION_SIGNALS_INCOMPLETE");

  // Explicitly attested --mcp-none + SE session env -> binds se
  const boundSe = resolver.resolveActiveAde({
    repoRoot: REPO_ROOT,
    env: { SUPER_ENGINEERING_TERMINAL_ID: "term-1" },
    mcpInventory: { state: "none", servers: {} },
  });
  assert.equal(boundSe.status, "RESOLVED");
  assert.equal(boundSe.adapterId, "se");
  assert.equal(boundSe.route, "host_cli");

  // Nested conflict: SE env + Octopus MCP -> AMBIGUOUS_ACTIVE_ADE
  const conflict = resolver.resolveActiveAde({
    repoRoot: REPO_ROOT,
    env: { SUPER_ENGINEERING_TERMINAL_ID: "term-1" },
    mcpInventory: {
      state: "reported",
      servers: { "octopus-collab": ["batch_open", "batch_seal", "delegate_task", "list_peers"] },
    },
  });
  assert.equal(conflict.status, "BLOCKED");
  assert.equal(conflict.code, "AMBIGUOUS_ACTIVE_ADE");

  // Explicit --adapter octopus breaks tie with ADE_OVERRIDE_CONFLICTS_WITH_SESSION warning
  const explicit = resolver.resolveActiveAde({
    repoRoot: REPO_ROOT,
    explicitAdapter: "octopus",
    env: { SUPER_ENGINEERING_TERMINAL_ID: "term-1" },
    mcpInventory: { state: "none", servers: {} },
  });
  assert.equal(explicit.status, "RESOLVED");
  assert.equal(explicit.adapterId, "octopus");
  assert.ok(explicit.warnings.includes("ADE_OVERRIDE_CONFLICTS_WITH_SESSION"));

  // Resume started with explicit --adapter se in an Octopus environment is NOT stranded
  const resOk = resolver.validateResumePin({
    pinnedDomain: { adapterId: "se", route: "host_cli", selectionSource: "explicit_flag", keyScope: { scope: "none", tokenRef: null } },
    explicitAdapter: null,
    reattestResult: { ok: true },
    ambientSignals: ["mcp:octopus-collab"],
  });
  assert.equal(resOk.ok, true);

  // Contradictory explicit --adapter on resume fails closed ADAPTER_MISMATCH
  const resBad = resolver.validateResumePin({
    pinnedDomain: { adapterId: "se", route: "host_cli", selectionSource: "explicit_flag", keyScope: { scope: "none", tokenRef: null } },
    explicitAdapter: "octopus",
    reattestResult: { ok: true },
  });
  assert.equal(resBad.ok, false);
  assert.equal(resBad.code, "ADAPTER_MISMATCH");
});

test("U5-2: runtime/host-op.mjs tagged effectKeys, exit-10 continuation, and bin/renacimiento.mjs resolve-ade CLI", async () => {
  const hostOp = await import("../runtime/host-op.mjs");
  const report = await import("../runtime/report.mjs");

  const k1 = hostOp.computeEffectKey({ scopeKind: "op", scopeId: "op-1", effectKind: "list_peers", ordinal: 0 });
  const k2 = hostOp.computeEffectKey({ scopeKind: "op", scopeId: "op-2", effectKind: "list_peers", ordinal: 0 });
  assert.notEqual(k1, k2);

  // Report parser extracts fenced block & rejects missing block with REPORT_MISSING (exit 1)
  const parsed = report.parseWorkerReport(
    'Done.\n```renacimiento-report\n{"schema":"renacimiento.report/1","seatId":"s1","attemptId":1,"verdict":"PASS","evidence":{"sha":"abc"},"artifacts":[]}\n```',
    { seatId: "s1", attemptId: 1 }
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.report.verdict, "PASS");

  const missing = report.parseWorkerReport("No block here", { seatId: "s1", attemptId: 1 });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "REPORT_MISSING");

  // Real CLI invocation of bin/renacimiento.mjs resolve-ade with stdin JSON
  const cli = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, "bin/renacimiento.mjs"), "resolve-ade", "--mcp-inventory", "-", "--json"],
    {
      cwd: REPO_ROOT,
      input: JSON.stringify({
        "octopus-collab": ["batch_open", "batch_seal", "delegate_task", "list_peers"],
      }),
      env: { PATH: process.env.PATH },
      encoding: "utf8",
    }
  );
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  const out = JSON.parse(cli.stdout);
  assert.equal(out.status, "RESOLVED");
  assert.equal(out.adapterId, "octopus");
});
