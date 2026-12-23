import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  FileLedgerStore,
  createInitialPhaseLedger,
  reducePhase,
  discoverAdapters,
} from "../runtime/index.mjs";
import {
  installAdapter,
  uninstallAdapter,
  doctorInstallation,
} from "../distribution/runner.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runGit(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

// E2E-1: Real git repository + shared/readonly_guard.py snapshot & tamper verification
test("E2E-1: readonly_guard.py detects tracked, untracked, chmod, and nested-repo mutations on a real git repo", () => {
  const tmp = makeTempDir("renacimiento-e2e-git-");
  try {
    const repo = path.join(tmp, "repo");
    const snap = path.join(tmp, "snapshot.json");
    fs.mkdirSync(repo, { recursive: true });
    runGit(repo, ["init", "-q"]);
    runGit(repo, ["config", "user.email", "test@example.com"]);
    runGit(repo, ["config", "user.name", "Test"]);
    fs.writeFileSync(path.join(repo, ".gitignore"), "ignored.log\n");
    fs.writeFileSync(path.join(repo, "app.txt"), "v1\n");
    runGit(repo, ["add", ".gitignore", "app.txt"]);
    runGit(repo, ["commit", "-q", "-m", "init"]);

    // Nested git repo
    const nested = path.join(repo, "nested");
    fs.mkdirSync(nested);
    runGit(nested, ["init", "-q"]);
    fs.writeFileSync(path.join(nested, "inner.txt"), "inner1\n");

    const guard = path.join(REPO_ROOT, "shared", "readonly_guard.py");
    const snapRes = spawnSync("python3", [guard, "snapshot", "--repo", repo, "--out", snap], { encoding: "utf8" });
    assert.equal(snapRes.status, 0, snapRes.stderr);

    // Clean verify passes
    const cleanRes = spawnSync("python3", [guard, "verify", "--repo", repo, "--snapshot", snap], { encoding: "utf8" });
    assert.equal(cleanRes.status, 0, cleanRes.stderr);

    // Mutate tracked file -> detected
    fs.writeFileSync(path.join(repo, "app.txt"), "v2\n");
    const dirtyTracked = spawnSync("python3", [guard, "verify", "--repo", repo, "--snapshot", snap], { encoding: "utf8" });
    assert.notEqual(dirtyTracked.status, 0);
    fs.writeFileSync(path.join(repo, "app.txt"), "v1\n");

    // Mutate executable bit -> detected
    fs.chmodSync(path.join(repo, "app.txt"), 0o755);
    const dirtyChmod = spawnSync("python3", [guard, "verify", "--repo", repo, "--snapshot", snap], { encoding: "utf8" });
    assert.notEqual(dirtyChmod.status, 0);
    fs.chmodSync(path.join(repo, "app.txt"), 0o644);

    // Add non-ignored untracked file -> detected
    fs.writeFileSync(path.join(repo, "sneaky.txt"), "hi\n");
    const dirtyUntracked = spawnSync("python3", [guard, "verify", "--repo", repo, "--snapshot", snap], { encoding: "utf8" });
    assert.notEqual(dirtyUntracked.status, 0);
    fs.unlinkSync(path.join(repo, "sneaky.txt"));

    // Mutate file inside nested git repo -> detected
    fs.writeFileSync(path.join(nested, "inner.txt"), "inner2\n");
    const dirtyNested = spawnSync("python3", [guard, "verify", "--repo", repo, "--snapshot", snap], { encoding: "utf8" });
    assert.notEqual(dirtyNested.status, 0);
    fs.writeFileSync(path.join(nested, "inner.txt"), "inner1\n");

    // Demonstrate documented audit-guard limitation: gitignored file passes post-check
    fs.writeFileSync(path.join(repo, "ignored.log"), "side-effect\n");
    const ignoredRes = spawnSync("python3", [guard, "verify", "--repo", repo, "--snapshot", snap], { encoding: "utf8" });
    assert.equal(ignoredRes.status, 0, "gitignored files are outside audit scope (proves why read_only_enforced needs preventive confinement)");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// E2E-2: Real filesystem install, multi-ADE coexistence, collision refusal, upgrade, rollback, uninstall
test("E2E-2: distribution installs pointer_stub (SE) and owned_tree (Octopus) side-by-side, refuses collisions/symlinks/edits, upgrades & uninstalls cleanly", async () => {
  const tmp = makeTempDir("renacimiento-e2e-dist-");
  try {
    const targetDir = path.join(tmp, "skills-target");
    fs.mkdirSync(targetDir, { recursive: true });

    // Seed foreign skill and symlink to test collision refusal
    const foreignDir = path.join(targetDir, "se-unslop");
    fs.mkdirSync(foreignDir);
    fs.writeFileSync(path.join(foreignDir, "SKILL.md"), "# User custom skill\n");

    const adapters = await discoverAdapters(REPO_ROOT);

    // Installing SE with prefix "se-" must refuse colliding with foreign-owned "se-unslop"
    const collisionRes = await installAdapter({
      repoRoot: REPO_ROOT,
      adapter: adapters.get("se"),
      targetDir,
      prefix: "se-",
    });
    assert.equal(collisionRes.status, "REFUSED");
    assert.equal(collisionRes.code, "FOREIGN_COLLISION");
    assert.equal(fs.readFileSync(path.join(foreignDir, "SKILL.md"), "utf8"), "# User custom skill\n");

    // Remove foreign collision, test SYMLINK_COLLISION refusal
    fs.rmSync(foreignDir, { recursive: true, force: true });
    const symlinkTarget = path.join(tmp, "external-skill");
    fs.mkdirSync(symlinkTarget);
    fs.symlinkSync(symlinkTarget, path.join(targetDir, "se-bro"));
    const symlinkRefuse = await installAdapter({
      repoRoot: REPO_ROOT,
      adapter: adapters.get("se"),
      targetDir,
      prefix: "se-",
    });
    assert.equal(symlinkRefuse.status, "REFUSED");
    assert.equal(symlinkRefuse.code, "SYMLINK_COLLISION");
    fs.unlinkSync(path.join(targetDir, "se-bro"));

    // Install SE (pointer_stub) AND Octopus (owned_tree) side-by-side

    const seInstall = await installAdapter({
      repoRoot: REPO_ROOT,
      adapter: adapters.get("se"),
      targetDir,
      prefix: "se-",
    });
    assert.equal(seInstall.status, "INSTALLED");
    assert.equal(seInstall.skillCount, 59, "58 core skills + 1 se setup skill");

    const octInstall = await installAdapter({
      repoRoot: REPO_ROOT,
      adapter: adapters.get("octopus"),
      targetDir,
      prefix: "octopus-",
    });
    assert.equal(octInstall.status, "INSTALLED");
    assert.equal(octInstall.skillCount, 59, "58 core skills + 1 octopus setup skill");

    // Verify bundled scripts & poteto-help docs preserved intact inside immutable bundle (D5 / B1 fix)
    const octStatechartScript = path.join(octInstall.bundleRoot, "skills", "statechart", "scripts", "statechart");
    assert.ok(fs.existsSync(octStatechartScript), "statechart script must exist in immutable bundle");
    const octPotetoHelp = fs.readFileSync(path.join(targetDir, "octopus-poteto-help", "SKILL.md"), "utf8");
    assert.ok(octPotetoHelp.includes("poteto-help"), "poteto-help SKILL.md present");
    assert.ok(fs.existsSync(path.join(octInstall.bundleRoot, "README.md")), "referenced README preserved in immutable bundle");

    // Doctor passes for both prefixes
    assert.equal(doctorInstallation({ targetDir, adapterId: "se", prefix: "se-" }).ok, true);
    assert.equal(doctorInstallation({ targetDir, adapterId: "octopus", prefix: "octopus-" }).ok, true);

    // Safe upgrade of unmodified SE installation succeeds cleanly
    const seUpgrade = await installAdapter({
      repoRoot: REPO_ROOT,
      adapter: adapters.get("se"),
      targetDir,
      prefix: "se-",
      bundleRevision: "0.1.1",
    });
    assert.equal(seUpgrade.status, "INSTALLED");
    assert.equal(doctorInstallation({ targetDir, adapterId: "se", prefix: "se-" }).ok, true);

    // User edits one installed file -> upgrade must REFUSE to overwrite user edits
    const editedFile = path.join(targetDir, "se-bro", "SKILL.md");
    fs.appendFileSync(editedFile, "\n<!-- user edit -->\n");
    const editRefuse = await installAdapter({
      repoRoot: REPO_ROOT,
      adapter: adapters.get("se"),
      targetDir,
      prefix: "se-",
    });
    assert.equal(editRefuse.status, "REFUSED");
    assert.equal(editRefuse.code, "USER_EDITED_TARGET");

    // Uninstall Octopus leaves SE completely intact
    const octUninstall = uninstallAdapter({ targetDir, adapterId: "octopus", prefix: "octopus-" });
    assert.equal(octUninstall.status, "UNINSTALLED");
    assert.equal(fs.existsSync(path.join(targetDir, "octopus-arena")), false);
    assert.equal(fs.existsSync(path.join(targetDir, "se-arena")), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// E2E-3: Real on-disk FileLedgerStore atomic persistence + simulated crash recovery
test("E2E-3: FileLedgerStore persists intent before I/O, survives crash reload, and atomically settles phase", () => {
  const tmp = makeTempDir("renacimiento-e2e-ledger-");
  try {
    const ledgerPath = path.join(tmp, "ledger.json");
    const store1 = new FileLedgerStore(ledgerPath);

    let state = createInitialPhaseLedger({
      runId: "e2e-run-1",
      phaseId: "e2e-phase-1",
      operationId: "arena.candidate",
      joinPolicy: "all",
      seats: [{ seatId: "c1" }],
    });
    state = reducePhase(state, {
      type: "GROUP_LAUNCH_INTENT",
      effectKey: "eff-c1",
      requestDigest: "dig-c1",
      seatIds: ["c1"],
    }).nextState;
    store1.saveAtomic(state);

    // Simulate process restart with a fresh FileLedgerStore
    const store2 = new FileLedgerStore(ledgerPath);
    let reloaded = store2.load();
    assert.equal(reloaded.pendingEffects["eff-c1"].requestDigest, "dig-c1");

    reloaded = reducePhase(reloaded, {
      type: "SEAT_ADMITTED",
      eventId: "e-adm",
      seatId: "c1",
      attemptId: 1,
      taskId: "t-c1",
      deliveryId: "d-c1",
      effectiveAuthority: "write_isolated",
    }).nextState;
    reloaded = reducePhase(reloaded, {
      type: "SEAT_REPORT",
      eventId: "e-rep",
      seatId: "c1",
      attemptId: 1,
      taskId: "t-c1",
      channel: "reply_thread",
      reportKey: "c1-final",
      deliveryId: "d-c1",
      transportStatus: "agreed",
      verdict: "PASS",
      evidence: { sha: "deadbeef", method: "e2e" },
    }).nextState;
    store2.saveAtomic(reloaded);

    const finalState = new FileLedgerStore(ledgerPath).load();
    assert.equal(finalState.phaseStatus, "settled");
    assert.equal(finalState.overallVerdict, "PASS");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// E2E-4: Real CLI execution of scripts/verify-adapters.mjs and scripts/verify-harness-free.py
test("E2E-4: verify-adapters.mjs and verify-harness-free.py both pass end-to-end as real CLI processes", () => {
  const purity = spawnSync("python3", [path.join(REPO_ROOT, "scripts", "verify-harness-free.py")], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(purity.status, 0, purity.stdout + purity.stderr);
  assert.match(purity.stdout, /PASS: 0 violations/);

  const adapterCheck = spawnSync("node", [path.join(REPO_ROOT, "scripts", "verify-adapters.mjs")], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(adapterCheck.status, 0, adapterCheck.stdout + adapterCheck.stderr);
  assert.match(adapterCheck.stdout, /PASS:/);
  assert.match(adapterCheck.stdout, /octopus/);
  assert.match(adapterCheck.stdout, /se/);
  assert.match(adapterCheck.stdout, /_fixture-dummy/);
});

// E2E-5: Full orchestrated multi-step workflow (discover -> probe -> gate -> launchGroup -> durable ledger -> settle)
test("E2E-5: full orchestrated Octopus batch workflow runs end-to-end from adapter discovery to settled disk ledger", async () => {
  const tmp = makeTempDir("renacimiento-e2e-orch-");
  try {
    const adapters = await discoverAdapters(REPO_ROOT);
    const oct = adapters.get("octopus");
    const probe = await oct.driver.probeRuntime({ workspaceRoot: tmp, overrides: { isolationEnforced: true } });
    assert.equal(probe.isolationEnforced, true);

    const open = await oct.driver.openPhase({ phaseId: "p-e2e", idempotencyKey: "k-open" });
    const store = new FileLedgerStore(path.join(tmp, "phase.ledger.json"));
    let state = createInitialPhaseLedger({
      runId: "r-e2e",
      phaseId: "p-e2e",
      operationId: "arena.candidate",
      joinPolicy: "all",
      seats: [{ seatId: "c1" }, { seatId: "c2" }],
    });

    // Persist intent BEFORE I/O
    state = reducePhase(state, {
      type: "GROUP_LAUNCH_INTENT",
      effectKey: "eff-oct-e2e",
      requestDigest: "req-e2e",
      seatIds: ["c1", "c2"],
    }).nextState;
    store.saveAtomic(state);

    const group = await oct.driver.launchGroup({
      batchId: open.batchId,
      effectKey: "eff-oct-e2e",
      orderedSeats: [{ seatId: "c1" }, { seatId: "c2" }],
    });
    for (const adm of group.admissions) {
      state = reducePhase(state, {
        type: "SEAT_ADMITTED",
        eventId: `adm-${adm.seatId}`,
        effectKey: "eff-oct-e2e",
        seatId: adm.seatId,
        attemptId: 1,
        taskId: adm.taskId,
        deliveryId: adm.deliveryId,
        effectiveAuthority: adm.effectiveAuthority,
      }).nextState;
    }
    const sealed = await oct.driver.sealPhase({ batchId: open.batchId });
    state = reducePhase(state, { type: "PHASE_SEALED", eventId: "seal-e2e", wakeStatus: sealed.wakeStatus }).nextState;
    store.saveAtomic(state);

    // Reload from disk and settle both seats with identical reportKey ("final")
    state = store.load();
    for (const seat of Object.values(state.seats)) {
      state = reducePhase(state, {
        type: "SEAT_REPORT",
        eventId: `rep-${seat.seatId}`,
        seatId: seat.seatId,
        attemptId: 1,
        taskId: seat.taskId,
        channel: "reply_thread",
        reportKey: "final",
        deliveryId: seat.activeDeliveryId,
        transportStatus: "agreed",
        verdict: "PASS",
        evidence: { sha: "abc123", method: "e2e" },
      }).nextState;
    }
    store.saveAtomic(state);

    const persisted = store.load();
    assert.equal(persisted.phaseStatus, "settled");
    assert.equal(persisted.overallVerdict, "PASS");
    assert.equal(persisted.consumedReportKeys.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
