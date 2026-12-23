import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("U6-1: unified install emits 59 entries with rn- default, verbatim disable-model-invocation, canonical rn-setup, and 0 broken links", async () => {
  const runner = await import("../distribution/runner.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u6-unified-"));
  try {
    const targetDir = path.join(tmp, "skills-root");
    const dataRoot = path.join(tmp, "data");
    const res = await runner.installDistribution({
      repoRoot: REPO_ROOT,
      targetDir,
      dataRoot,
      prefix: "rn-",
    });
    assert.equal(res.status, "INSTALLED");
    assert.equal(res.installMode, "unified");
    assert.equal(res.skillCount, 59);
    assert.ok(fs.existsSync(path.join(targetDir, "rn-poteto-mode", "SKILL.md")));
    assert.ok(fs.existsSync(path.join(targetDir, "rn-setup", "SKILL.md")));

    // Frontmatter parity: disable-model-invocation: true preserved
    const potetoMd = fs.readFileSync(path.join(targetDir, "rn-poteto-mode", "SKILL.md"), "utf8");
    assert.match(potetoMd, /^disable-model-invocation:\s*true$/m);
    assert.match(potetoMd, /WorkerContext/);
    assert.match(potetoMd, /--mcp-inventory -/);

    const setupMd = fs.readFileSync(path.join(targetDir, "rn-setup", "SKILL.md"), "utf8");
    assert.match(setupMd, /^name:\s*rn-setup$/m);
    assert.match(setupMd, /^disable-model-invocation:\s*true$/m);

    // Bundle preserves exact repo tree (0 broken relative links in skills/poteto-help/SKILL.md -> ../../README.md)
    assert.ok(fs.existsSync(path.join(res.bundleRoot, "README.md")));
    assert.ok(fs.existsSync(path.join(res.bundleRoot, "skills", "statechart", "scripts", "statechart")));
    assert.ok(fs.existsSync(path.join(res.bundleRoot, "adapters", "octopus", "adapter.json")));
    assert.ok(fs.existsSync(path.join(res.bundleRoot, "adapters", "se", "adapter.json")));
    assert.equal(fs.existsSync(path.join(res.bundleRoot, "adapters", "_fixture-dummy")), false);

    // Doctor passes
    const doc = runner.doctorDistribution({ targetDir, dataRoot, prefix: "rn-", installMode: "unified" });
    assert.equal(doc.ok, true, doc.issues?.join("; "));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("U6-2: B6/B16 full mode detection (0644->0666), nested .git refusal, path-bearing prefix refusal, and crash recovery", async () => {
  const runner = await import("../distribution/runner.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u6-safety-"));
  try {
    const targetDir = path.join(tmp, "skills-root");
    const dataRoot = path.join(tmp, "data");

    // Path-bearing prefix refused with INVALID_NAME_COMPONENT (exit 4)
    const badPrefix = await runner.installDistribution({
      repoRoot: REPO_ROOT,
      targetDir,
      dataRoot,
      prefix: "../escape-",
    });
    assert.equal(badPrefix.status, "REFUSED");
    assert.equal(badPrefix.code, "INVALID_NAME_COMPONENT");

    // Install cleanly
    const ok = await runner.installDistribution({
      repoRoot: REPO_ROOT,
      targetDir,
      dataRoot,
      prefix: "rn-",
    });
    assert.equal(ok.status, "INSTALLED");

    // 0644 -> 0666 permission change detected by doctor & refused on uninstall
    const skillFile = path.join(targetDir, "rn-bro", "SKILL.md");
    fs.chmodSync(skillFile, 0o666);
    const modeDoc = runner.doctorDistribution({ targetDir, dataRoot, prefix: "rn-", installMode: "unified" });
    assert.equal(modeDoc.ok, false);
    assert.match(modeDoc.issues.join(" "), /USER_EDITED_TARGET|mode/i);
    fs.chmodSync(skillFile, 0o644);

    // Nested .git directory inside owned entry detected & refused on uninstall
    const rogueGit = path.join(targetDir, "rn-bro", ".git");
    fs.mkdirSync(rogueGit, { recursive: true });
    fs.writeFileSync(path.join(rogueGit, "HEAD"), "ref: refs/heads/main\n");
    const gitRefuse = runner.uninstallDistribution({ targetDir, dataRoot, prefix: "rn-", installMode: "unified" });
    assert.equal(gitRefuse.status, "REFUSED");
    assert.equal(gitRefuse.code, "USER_EDITED_TARGET");
    fs.rmSync(rogueGit, { recursive: true, force: true });

    // Simulate crash mid-swap during upgrade -> next transaction recovers cleanly!
    const crashed = await runner.installDistribution({
      repoRoot: REPO_ROOT,
      targetDir,
      dataRoot,
      prefix: "rn-",
      bundleRevision: "rev-crash-test",
      faultAtSwapIndex: 2,
    });
    assert.equal(crashed.status, "FAILED_ROLLED_BACK");

    const postCrashDoc = runner.doctorDistribution({ targetDir, dataRoot, prefix: "rn-", installMode: "unified" });
    assert.equal(postCrashDoc.ok, true, postCrashDoc.issues?.join("; "));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("U6-3: project-scope self-contained refuses unignored target & pinned install uses canonical <prefix>setup", async () => {
  const runner = await import("../distribution/runner.mjs");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u6-proj-"));
  try {
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(repo, { recursive: true });
    const git = (...args) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    git("init");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "T");
    fs.writeFileSync(path.join(repo, "f.txt"), "hi\n");
    git("add", "f.txt");
    git("commit", "-m", "init");

    const unignoredTarget = path.join(repo, ".agents", "skills");
    const refused = await runner.installDistribution({
      repoRoot: REPO_ROOT,
      targetDir: unignoredTarget,
      projectRoot: repo,
      scope: "project",
      selfContained: true,
      dataRoot: path.join(tmp, "data"),
      prefix: "rn-",
    });
    assert.equal(refused.status, "REFUSED");
    assert.equal(refused.code, "PROJECT_TARGET_NOT_IGNORED");

    // Add to .gitignore -> succeeds
    fs.writeFileSync(path.join(repo, ".gitignore"), ".agents/skills/\n.renacimiento/\n");
    const allowed = await runner.installDistribution({
      repoRoot: REPO_ROOT,
      targetDir: unignoredTarget,
      projectRoot: repo,
      scope: "project",
      selfContained: true,
      dataRoot: path.join(tmp, "data"),
      prefix: "rn-",
    });
    assert.equal(allowed.status, "INSTALLED");

    // Pinned install with --adapter octopus --prefix oct- produces canonical oct-setup (NOT oct-octopus-setup)
    const pinned = await runner.installDistribution({
      repoRoot: REPO_ROOT,
      adapterId: "octopus",
      targetDir: path.join(tmp, "pinned-root"),
      dataRoot: path.join(tmp, "data"),
      prefix: "oct-",
    });
    assert.equal(pinned.status, "INSTALLED");
    assert.ok(fs.existsSync(path.join(tmp, "pinned-root", "oct-setup", "SKILL.md")));
    assert.equal(fs.existsSync(path.join(tmp, "pinned-root", "oct-octopus-setup")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("U7-1: distribution/targets.mjs handles X/Y loader overlap warning, WSL stopped-vs-absent parsing, and full CLI install/doctor/uninstall", async () => {
  const targets = await import("../distribution/targets.mjs");

  // X/Y loader overlap: A reads [X], B reads [X, Y], C reads [Y] -> reports duplicate visibility for B
  const sel = targets.selectInstallRoots([
    { loaderId: "A", roots: ["/roots/X"] },
    { loaderId: "B", roots: ["/roots/X", "/roots/Y"] },
    { loaderId: "C", roots: ["/roots/Y"] },
  ]);
  assert.deepEqual(sel.selectedRoots.sort(), ["/roots/X", "/roots/Y"]);
  assert.ok(sel.warnings.includes("DUPLICATE_VISIBILITY_WARNING"));
  assert.ok(sel.duplicateLoaders.includes("B"));

  // WSL stopped vs absent distinction
  const wsl = targets.classifyWslDistro({
    requested: "Ubuntu",
    allDistros: ["Ubuntu", "Debian"],
    runningDistros: ["Debian"],
  });
  assert.equal(wsl.ok, false);
  assert.equal(wsl.code, "WSL_DISTRO_STOPPED");

  const wslMissing = targets.classifyWslDistro({
    requested: "Fedora",
    allDistros: ["Ubuntu"],
    runningDistros: ["Ubuntu"],
  });
  assert.equal(wslMissing.ok, false);
  assert.equal(wslMissing.code, "TARGET_NOT_FOUND");

  // Real CLI install -> doctor -> uninstall
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rn-u7-cli-"));
  try {
    const targetDir = path.join(tmp, "target");
    const env = { ...process.env, RENACIMIENTO_DATA_HOME: path.join(tmp, "data") };
    const inst = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "bin/renacimiento.mjs"), "install", "--target", targetDir, "--prefix", "rn-", "--json"],
      { cwd: REPO_ROOT, env, encoding: "utf8" }
    );
    assert.equal(inst.status, 0, inst.stdout + inst.stderr);
    assert.equal(JSON.parse(inst.stdout).skillCount, 59);

    const doc = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "bin/renacimiento.mjs"), "doctor", "--target", targetDir, "--prefix", "rn-", "--json"],
      { cwd: REPO_ROOT, env, encoding: "utf8" }
    );
    assert.equal(doc.status, 0, doc.stdout + doc.stderr);
    assert.equal(JSON.parse(doc.stdout).ok, true);

    const uninst = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "bin/renacimiento.mjs"), "uninstall", "--target", targetDir, "--prefix", "rn-", "--json"],
      { cwd: REPO_ROOT, env, encoding: "utf8" }
    );
    assert.equal(uninst.status, 0, uninst.stdout + uninst.stderr);
    assert.equal(JSON.parse(uninst.stdout).status, "UNINSTALLED");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
