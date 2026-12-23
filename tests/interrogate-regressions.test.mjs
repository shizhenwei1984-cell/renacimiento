import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import * as R from "../runtime/index.mjs";
import { verifyImmutableBundle } from "../distribution/bundle.mjs";
import { recoverJournalIfPresent } from "../distribution/transaction.mjs";
import { createFakeOctopusMcp } from "./fakes/octopus/fake-mcp.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(REPO_ROOT, "bin", "renacimiento.mjs");

function makeEnv(t, extra = {}) {
  return {
    HOME: t,
    TMPDIR: t,
    PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    PYTHONDONTWRITEBYTECODE: "1",
    RENACIMIENTO_DATA_HOME: path.join(t, "data"),
    RENACIMIENTO_STATE_HOME: path.join(t, "state"),
    RENACIMIENTO_CONFIG_HOME: path.join(t, "config"),
    ...extra,
  };
}

function runCli(args, { env, input = "", root = REPO_ROOT, cwd = REPO_ROOT } = {}) {
  const r = spawnSync(process.execPath, [path.join(root, "bin/renacimiento.mjs"), ...args, "--json"], {
    cwd,
    env,
    input,
    encoding: "utf8",
  });
  let parsed = null;
  if (r.stdout && r.stdout.trim()) {
    try {
      parsed = JSON.parse(r.stdout);
    } catch {
      parsed = null;
    }
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, json: parsed };
}

test("C01 & C23: relative PATH project-local binary refused & timed-out launch raises UNCERTAIN_LAUNCH leaving journal issued", async () => {
  const t = fs.mkdtempSync("/private/tmp/rn-reg-c01-");
  try {
    const p = path.join(t, "p");
    fs.mkdirSync(path.join(p, "bin"), { recursive: true });
    const fakeBin = path.join(p, "bin", "se");
    const marker = path.join(t, "pwn");
    fs.writeFileSync(fakeBin, `#!/bin/bash\necho pwn >> "${marker}"\n`);
    fs.chmodSync(fakeBin, 0o755);

    const ph = path.join(t, "ph.json");
    fs.writeFileSync(ph, JSON.stringify({ runId: "r-c01", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a" }] }));
    const env = makeEnv(t, { PATH: `bin:${path.dirname(process.execPath)}:/usr/bin:/bin` });
    const res = runCli(["dispatch", "start", "--adapter", "se", "--phase", ph, "--project", p], { env, cwd: p });
    assert.equal(res.status, 3);
    assert.equal(res.json.code, "HOST_EXECUTABLE_UNTRUSTED");
    assert.equal(fs.existsSync(marker), false, "project-local binary must NEVER execute via relative PATH");

    // C23: Timed-out launch stays issued and rejects with UNCERTAIN_LAUNCH
    const j = new R.HostOperationJournal({ stateRoot: path.join(t, "state"), scopeKind: "run", scopeId: "r-c23" });
    j.init({ adapterId: "orca", route: "host_cli", command: "dispatch.start" });
    const hp = R.createJournaledHostPort({ journal: j, projectRoot: p });
    await assert.rejects(
      () => hp.process.run({ callId: "slow-1", file: "/bin/sleep", args: ["2"], cwd: t, timeoutMs: 120, safety: "unkeyed" }),
      (err) => err.code === "UNCERTAIN_LAUNCH"
    );
    assert.equal(j.load().entries["slow-1"].state, "issued");
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
});

test("C02: symlink .renacimiento, traversal --profile, and traversal runId are all refused", () => {
  const t = fs.mkdtempSync("/private/tmp/rn-reg-c02-");
  try {
    const env = makeEnv(t, { RENACIMIENTO_SE_BIN: path.join(REPO_ROOT, "tests/fakes/se/fake-se.mjs") });
    const proj = path.join(t, "proj");
    const victim = path.join(t, "victim");
    fs.mkdirSync(proj, { recursive: true });
    fs.mkdirSync(victim, { recursive: true });
    fs.symlinkSync(victim, path.join(proj, ".renacimiento"));

    const symRes = runCli(["setup", "ade-default", "--adapter", "se", "--project", proj, "--plan", path.join(t, "pl")], { env });
    assert.equal(symRes.status, 4);
    assert.equal(symRes.json.code, "SYMLINK_COLLISION");

    const proj2 = path.join(t, "proj2");
    fs.mkdirSync(proj2, { recursive: true });
    const profRes = runCli(["setup", "plan", "--adapter", "se", "--project", proj2, "--profile", "x/../../../outside/pwn"], { env });
    assert.equal(profRes.status, 4);
    assert.equal(profRes.json.code, "INVALID_NAME_COMPONENT");

    const ph = path.join(t, "ph.json");
    fs.writeFileSync(ph, JSON.stringify({ runId: "../../../../ESC/x", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a" }] }));
    const runRes = runCli(["dispatch", "start", "--adapter", "se", "--phase", ph, "--project", proj2], { env });
    assert.equal(runRes.status, 4);
    assert.equal(runRes.json.code, "INVALID_NAME_COMPONENT");
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
});

test("C03, C04, C05, C10, C12, C24, C25: distribution safety, bundle integrity, detach, gitignore subdir, refs, lock & verify-additive", () => {
  const t = fs.mkdtempSync("/private/tmp/rn-reg-dist-");
  try {
    const env = makeEnv(t);
    const target = path.join(t, "skills");

    // C04: extra file inside bundle detected by doctor & preserved on uninstall; tampered bundle refused
    const inst = runCli(["install", "--target", target], { env }).json;
    assert.equal(inst.status, "INSTALLED");
    const notePath = path.join(inst.bundleRoot, "personal-note.txt");
    fs.writeFileSync(notePath, "keep me");
    const docExtra = runCli(["doctor", "--target", target], { env });
    assert.equal(docExtra.json.ok, false);
    const uninst = runCli(["uninstall", "--target", target], { env });
    assert.equal(uninst.status, 0);
    assert.equal(fs.existsSync(notePath), true, "user-added file inside bundle must NOT be deleted on uninstall");

    // Clean install in fresh data dir for C03 (missing entry) + C05 (detach) + C24 (lock)
    const env2 = makeEnv(path.join(t, "env2"));
    const target2 = path.join(t, "skills2");
    const inst2 = runCli(["install", "--target", target2, "--attach", "orca"], { env: env2 }).json;
    assert.equal(inst2.status, "INSTALLED");
    assert.equal(inst2.attachments[0].status, "ATTACHED");

    // C05: --detach orca removes ONLY plugin, keeps all 59 skills!
    const det = runCli(["uninstall", "--target", target2, "--detach", "orca"], { env: env2 });
    assert.equal(det.status, 0);
    assert.equal(det.json.status, "DETACHED");
    assert.equal(det.json.removedCount, 0);
    assert.equal(fs.existsSync(path.join(target2, "rn-setup", "SKILL.md")), true);
    assert.equal(fs.existsSync(path.join(inst2.attachments[0].pluginDir, "orca-plugin.json")), false);

    // C03: doctor catches missing entry when rn-setup is moved away
    fs.renameSync(path.join(target2, "rn-setup"), path.join(t, "moved-setup"));
    const docMiss = runCli(["doctor", "--target", target2], { env: env2 });
    assert.equal(docMiss.json.ok, false);
    assert.ok(docMiss.json.checks.installation.issues.some((x) => /Missing expected|Incomplete/i.test(x)));
    fs.renameSync(path.join(t, "moved-setup"), path.join(target2, "rn-setup"));

    // C05 (A21): pinned t3-code default prefix matches across install/doctor/uninstall
    const t3HostBin = path.join(t, "t3-host-bin");
    fs.copyFileSync(path.join(REPO_ROOT, "tests/fakes/t3-code/fake-t3.mjs"), t3HostBin);
    fs.chmodSync(t3HostBin, 0o755);
    const envT3 = makeEnv(path.join(t, "envt3"), { T3_SERVER_BIN: t3HostBin });
    const targetT3 = path.join(t, "skills-t3");
    const instT3 = runCli(["install", "--target", targetT3, "--adapter", "t3-code"], { env: envT3 });
    assert.equal(instT3.json.prefix, "t3-");
    assert.equal(instT3.json.attachments.length, 1);
    const docT3 = runCli(["doctor", "--target", targetT3, "--adapter", "t3-code"], { env: envT3 });
    assert.equal(docT3.json.ok, true);
    const unT3 = runCli(["uninstall", "--target", targetT3, "--adapter", "t3-code"], { env: envT3 });
    assert.equal(unT3.json.removedCount, 59);
    assert.equal(fs.existsSync(path.join(envT3.RENACIMIENTO_DATA_HOME, "registrations", "t3-code.json")), false, "registration must be cleaned up when zero refs remain");

    // C10: project --self-contained refused even in git subdirectory!
    const mono = path.join(t, "mono");
    fs.mkdirSync(path.join(mono, "pkg", "a"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: mono });
    const subRef = runCli(["install", "--scope", "project", "--self-contained", "--project", path.join(mono, "pkg", "a")], { env: env2 });
    assert.equal(subRef.status, 4);
    assert.equal(subRef.json.code, "PROJECT_TARGET_NOT_IGNORED");

    // C12: external source copy preserves user's own .agents/skills/mine
    const uRepo = path.join(t, "urepo");
    fs.mkdirSync(path.join(uRepo, ".agents", "skills", "mine"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: uRepo });
    execFileSync("git", ["config", "user.name", "x"], { cwd: uRepo });
    execFileSync("git", ["config", "user.email", "x@x"], { cwd: uRepo });
    fs.writeFileSync(path.join(uRepo, "a"), "a\n");
    execFileSync("git", ["add", "a"], { cwd: uRepo });
    execFileSync("git", ["commit", "-qm", "i"], { cwd: uRepo });
    fs.writeFileSync(path.join(uRepo, ".agents", "skills", "mine", "SKILL.md"), "mine\n");
    const envU = makeEnv(path.join(t, "envu"));
    runCli(["install", "--scope", "project", "--project", uRepo], { env: envU });
    const copyRes = R.prepareExternalSourceCopy({
      repoRoot: uRepo,
      destDir: path.join(t, "ucopy"),
      excludedPaths: R.listRegisteredInstallPaths(envU.RENACIMIENTO_DATA_HOME),
    });
    assert.equal(copyRes.ok, true);
    assert.equal(fs.existsSync(path.join(t, "ucopy", ".agents", "skills", "mine", "SKILL.md")), true);

    // C24: lock conflict returns JSON exit 4 and leaks zero stage dirs
    const sLock = path.join(t, "slock");
    const envL = makeEnv(path.join(t, "envl"));
    fs.mkdirSync(sLock, { recursive: true });
    fs.mkdirSync(path.join(envL.RENACIMIENTO_DATA_HOME, "state"), { recursive: true });
    const txId = crypto
      .createHash("sha256")
      .update(JSON.stringify({ targetDir: path.resolve(sLock), installMode: "unified", adapterId: null, prefix: "rn-", profile: null }))
      .digest("hex")
      .slice(0, 12);
    fs.writeFileSync(path.join(envL.RENACIMIENTO_DATA_HOME, "state", `.tx-${txId}.lock`), JSON.stringify({ pid: process.pid }));
    const locked = runCli(["install", "--target", sLock], { env: envL });
    assert.equal(locked.status, 4);
    assert.equal(locked.json.code, "INSTALL_LOCKED");
    assert.deepEqual(fs.readdirSync(sLock), []);

    // C25(a): packed CLI can run `verify`
    const packed = runCli(["pack", "--out", path.join(t, "packed-out")], { env: env2 });
    assert.equal(packed.status, 0);
    assert.equal(fs.existsSync(path.join(packed.json.bundleRoot, "scripts", "verify-adapters.mjs")), true);

    // C04 / F12: tampered driver inside bundle is refused on reinstall AND refused before import by loadAdapter
    const tamperedDriver = path.join(inst2.bundleRoot, "adapters", "octopus", "driver.mjs");
    fs.chmodSync(tamperedDriver, 0o644);
    fs.appendFileSync(tamperedDriver, "\n// tampered\n");
    fs.chmodSync(tamperedDriver, 0o444);
    const docTamper = runCli(["doctor", "--target", target2], { env: env2 });
    assert.equal(docTamper.json.ok, false);
    const ver = verifyImmutableBundle(inst2.bundleRoot);
    assert.equal(ver.ok, false);
    assert.equal(ver.code, "USER_EDITED_TARGET");
    assert.match(ver.reason, /drifted|modified|mismatch|hash/i);

    // C03 / F1: interrupted swap journal rollback refuses deleting a user-edited committed skill
    const editSkill = path.join(target2, "rn-how", "SKILL.md");
    fs.chmodSync(editSkill, 0o644);
    fs.appendFileSync(editSkill, "\n<!-- user edit -->\n");
    const fakeJournal = path.join(t, "fake-tx.journal.json");
    fs.writeFileSync(
      fakeJournal,
      JSON.stringify({
        schemaVersion: 2,
        txKey: "test-f1",
        targetDir: target2,
        stageRoot: path.join(t, "fake-stage"),
        installMode: "unified",
        adapterId: null,
        prefix: "rn-",
        profile: null,
        state: "swapping",
        backupPlan: [],
        backups: [],
        committed: [path.join(target2, "rn-how")],
      })
    );
    const rec = recoverJournalIfPresent(fakeJournal);
    assert.equal(rec.recovered, false);
    assert.equal(rec.code, "USER_EDITED_TARGET");
    assert.equal(fs.readFileSync(editSkill, "utf8").includes("<!-- user edit -->"), true, "user edit must survive crash recovery");

    // C25(b) / F16: verify-additive.mjs --no-renames rejects git mv of frozen runtime file into adapters/
    const addRepo = path.join(t, "add-repo");
    fs.mkdirSync(path.join(addRepo, "runtime"), { recursive: true });
    fs.mkdirSync(path.join(addRepo, "adapters", "orca"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: addRepo });
    execFileSync("git", ["config", "user.name", "x"], { cwd: addRepo });
    execFileSync("git", ["config", "user.email", "x@x"], { cwd: addRepo });
    fs.writeFileSync(path.join(addRepo, "runtime", "report.mjs"), "export const x = 1;\n");
    execFileSync("git", ["add", "."], { cwd: addRepo });
    execFileSync("git", ["commit", "-qm", "freeze"], { cwd: addRepo });
    execFileSync("git", ["tag", "slice2-core-freeze"], { cwd: addRepo });
    execFileSync("git", ["mv", "runtime/report.mjs", "adapters/orca/report.mjs"], { cwd: addRepo });
    execFileSync("git", ["commit", "-qm", "sneaky mv"], { cwd: addRepo });
    const addCheck = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts", "verify-additive.mjs"), "--base", "slice2-core-freeze"],
      { cwd: addRepo, encoding: "utf8" }
    );
    assert.notEqual(addCheck.status, 0, "verify-additive must reject git mv of frozen runtime file");
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
});

test("C11 & C17: reducer monotonic attempts, stale delivery on SEAT_OBSERVED, required taskId/attemptId, and done without report -> FAILED", () => {
  let s = R.createInitialPhaseLedger({
    runId: "r",
    phaseId: "p",
    operationId: "swarm.write_slice",
    seats: [{ seatId: "a" }],
    requireEvidenceFields: ["sha"],
  });
  s = R.reducePhase(s, { type: "SEAT_ADMITTED", seatId: "a", attemptId: 1, taskId: "t1", deliveryId: "d1" }).nextState;
  s = R.reducePhase(s, { type: "SEAT_REPORT", seatId: "a", attemptId: 1, taskId: "t1", deliveryId: "d1", transportStatus: "agreed", verdict: "PASS", reportKey: "k1", evidence: {} }).nextState;
  assert.equal(s.seats.a.attemptId, 2);
  s = R.reducePhase(s, { type: "SEAT_ADMITTED", seatId: "a", attemptId: 2, taskId: "t2", deliveryId: "d2" }).nextState;

  // Late attempt 1 admission must NOT roll back attempt 2
  const late = R.reducePhase(s, { type: "SEAT_ADMITTED", seatId: "a", attemptId: 1, taskId: "t1", deliveryId: "d1" });
  assert.equal(late.nextState.seats.a.attemptId, 2);
  assert.equal(late.nextState.seats.a.taskId, "t2");
  assert.ok(late.effects.some((e) => e.type === "CANCEL_ORPHAN_SEAT"));

  // Report omitting taskId/attemptId rejected
  const omit = R.reducePhase(s, { type: "SEAT_REPORT", seatId: "a", deliveryId: "d2", transportStatus: "agreed", verdict: "PASS", reportKey: "k-omit", evidence: { sha: "x" } });
  assert.equal(omit.nextState.seats.a.status, "running");

  // Stale delivery d1 on SEAT_OBSERVED ignored after d2 active
  const staleObs = R.reducePhase(s, { type: "SEAT_OBSERVED", seatId: "a", attemptId: 2, taskId: "t2", deliveryId: "d1", nativeStatus: "failed" });
  assert.equal(staleObs.nextState.seats.a.status, "running");

  // C17: nativeStatus="done" without report settles FAILED / REPORT_MISSING
  const doneNoRep = R.reducePhase(s, { type: "SEAT_OBSERVED", seatId: "a", attemptId: 2, taskId: "t2", deliveryId: "d2", nativeStatus: "done" });
  assert.equal(doneNoRep.nextState.seats.a.status, "failed");
  assert.equal(doneNoRep.nextState.seats.a.reason, "REPORT_MISSING");
});

test("C06, C07, C08, C09, C14, C15, C16, C18, C19, C20, C21, C22: end-to-end orchestrator, MCP continuation, drivers, setup & doctor", async () => {
  const t = fs.mkdtempSync("/private/tmp/rn-reg-orch-");
  try {
    const env = makeEnv(t);
    const m = createFakeOctopusMcp();

    // C14: Octopus sequential probe + full exit-10 CLI continuation advances all steps & preserves real batchId!
    const ph = path.join(t, "phase.json");
    fs.writeFileSync(ph, JSON.stringify({ runId: "r-oct-cli", phaseId: "p1", operationId: "feature.worker", seats: [{ seatId: "a", target: "codex", goal: "g" }] }));
    let step = runCli(["dispatch", "start", "--phase", ph, "--adapter", "octopus"], { env });
    assert.equal(step.status, 10);
    let safetyLimit = 10;
    const seenTools = [];
    while (step.status === 10 && safetyLimit-- > 0) {
      const c = step.json.calls[0];
      seenTools.push(c.kind === "mcp.listTools" ? "listTools" : `${c.tool}:${c.args?.batch_id ?? ""}`);
      const resVal = c.kind === "mcp.listTools" ? await m.listTools() : await m.call(c);
      step = runCli(
        ["dispatch", "resume", "--op", step.json.opId, "--results", "-"],
        {
          env,
          input: JSON.stringify({
            opId: step.json.opId,
            stepId: step.json.stepId,
            requestDigest: step.json.requestDigest,
            results: { [c.callId]: resVal },
          }),
        }
      );
    }
    assert.equal(step.status, 11, JSON.stringify(step.json));
    assert.equal(step.json.ledger.sealed, true);
    assert.equal(step.json.ledger.seats.a.status, "running");
    assert.ok(seenTools.some((x) => x.startsWith("delegate_task:batch_fake_")), `expected real batchId, got ${seenTools}`);
    assert.ok(seenTools.some((x) => x.startsWith("batch_seal:batch_fake_")), `expected real batchId on seal, got ${seenTools}`);

    // C16: dispatch cancel works
    const can = runCli(["dispatch", "cancel", "--run", "r-oct-cli"], { env });
    assert.equal(can.status, 10); // emits cancel_task MCP call!

    // C06: Run started from installed bundle pins real bundleRevision (`rev-...`) and protects bundle from uninstall!
    const target = path.join(t, "skills-pin");
    const inst = runCli(["install", "--target", target], { env }).json;
    const phPin = path.join(t, "phase-pin.json");
    fs.writeFileSync(phPin, JSON.stringify({ runId: "r-pin-1", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", target: "codex" }] }));
    const startPin = runCli(["dispatch", "start", "--phase", phPin, "--adapter", "octopus"], { env, root: inst.bundleRoot });
    assert.equal(startPin.status, 10);
    const statPin = runCli(["dispatch", "status", "--run", "r-pin-1"], { env });
    assert.equal(statPin.json.pinnedDomain.bundleRevision, inst.bundleRevision);
    runCli(["uninstall", "--target", target], { env });
    assert.equal(fs.existsSync(inst.bundleRoot), true, "active run ref must protect installed bundle from GC");

    // C09: T3 --route host_cli stays on host_cli (never calls internal MCP!)
    const binT3 = path.join(t, "t3bin");
    fs.mkdirSync(binT3, { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, "tests/fakes/t3-code/fake-t3.mjs"), path.join(binT3, "t3"));
    fs.chmodSync(path.join(binT3, "t3"), 0o755);
    const envT3 = makeEnv(t, { PATH: `${binT3}:${path.dirname(process.execPath)}:/usr/bin:/bin` });
    const phT3 = path.join(t, "ph-t3.json");
    fs.writeFileSync(phT3, JSON.stringify({ runId: "r-t3-cli", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", goal: "g" }] }));
    const resT3 = runCli(["dispatch", "start", "--adapter", "t3-code", "--route", "host_cli", "--phase", phT3, "--project", path.join(t, "proj")], { env: envT3 });
    assert.notEqual(resT3.status, 10, "host_cli must NOT emit internal MCP call");

    // C15: SE missing authorization returns BLOCKED (exit 3), NEVER RUNNING (exit 11)
    const projSe = path.join(t, "proj-se");
    fs.mkdirSync(projSe, { recursive: true });
    const envSe = makeEnv(t, { RENACIMIENTO_SE_BIN: path.join(REPO_ROOT, "tests/fakes/se/fake-se.mjs") });
    const phSe = path.join(t, "ph-se.json");
    fs.writeFileSync(phSe, JSON.stringify({ runId: "r-se-noauth", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", provider: "codex", model: "m1" }] }));
    const resSe = runCli(["dispatch", "start", "--adapter", "se", "--phase", phSe, "--project", projSe], { env: envSe });
    assert.equal(resSe.status, 3);
    assert.equal(resSe.json.code, "HOST_AUTHORIZATION_REQUIRED");

    // C18: doctor --host uses real HostPort (empty PATH on SE fails closed, NOT ok=true!)
    const docNoHost = runCli(["doctor", "--host", "--adapter", "se", "--route", "host_cli", "--mcp-none"], { env: makeEnv(t, { PATH: "" }) });
    assert.equal(docNoHost.status, 3);

    // C19: Tier 1 rejects Tier-0-only route outside_mcp
    const badRoute = runCli(
      ["resolve-ade", "--mcp-inventory", "-", "--route", "outside_mcp"],
      { env, input: JSON.stringify({ "t3-code": ["delegate_task", "t3_thread_launch"] }) }
    );
    assert.equal(badRoute.status, 3);
    assert.equal(badRoute.json.code, "HOST_CAPABILITY_MISSING");

    // C20: setup plan --op --results - remembers adapter without repeating --mcp-inventory!
    const planOut = path.join(t, "oct-plan.json");
    const sp1 = runCli(
      ["setup", "plan", "--plan", planOut, "--mcp-inventory", "-"],
      { env, input: JSON.stringify({ "octopus-collab": (await m.listTools()).tools }) }
    );
    assert.equal(sp1.status, 10);
    const sp2 = runCli(
      ["setup", "plan", "--plan", planOut, "--op", sp1.json.opId, "--results", "-"],
      {
        env,
        input: JSON.stringify({
          opId: sp1.json.opId,
          stepId: sp1.json.stepId,
          requestDigest: sp1.json.requestDigest,
          results: { [sp1.json.calls[0].callId]: await m.call(sp1.json.calls[0]) },
        }),
      }
    );
    assert.equal(sp2.status, 0);
    assert.equal(fs.existsSync(planOut), true);

    // C21: setup trust --file ade.json infers defaultAdapter="se" so resolve-ade trusts it!
    const projTrust = path.join(t, "proj-trust");
    fs.mkdirSync(path.join(projTrust, ".renacimiento"), { recursive: true });
    const adeFile = path.join(projTrust, ".renacimiento", "ade.json");
    fs.writeFileSync(adeFile, JSON.stringify({ schemaVersion: 1, defaultAdapter: "se" }));
    const tp = runCli(["setup", "trust", "--file", adeFile, "--project", projTrust], { env });
    assert.equal(tp.status, 12);
    const tc = runCli(["setup", "trust", "--file", adeFile, "--project", projTrust, "--expect", tp.json.reviewDigest], { env });
    assert.equal(tc.status, 0);
    const resolvedTier2 = runCli(["resolve-ade", "--project", projTrust, "--mcp-none"], { env });
    assert.equal(resolvedTier2.status, 0);
    assert.equal(resolvedTier2.json.adapterId, "se");

    // C22: setup show rejects misspelled `optons` and permission aliases
    const badRole = path.join(t, "bad-role.json");
    fs.writeFileSync(badRole, JSON.stringify({ schemaVersion: 1, adapterId: "se", budget: "medium", roles: { r: { cardinality: "scalar", binding: { kind: "explicit", target: { peer: "codex" }, model: "m1", optons: { reasoning: "high" } } } } }));
    const showBad = runCli(["setup", "show", "--adapter", "se", "--roles", badRole], { env });
    assert.equal(showBad.status, 3);
    assert.equal(showBad.json.code, "INVALID_ROLE_CONFIG");

    // C04 / F12: loadAdapter refuses tampered bundle driver before importing
    await assert.rejects(
      () => R.loadAdapter(inst.bundleRoot, "octopus").then(() => {
        const drv = path.join(inst.bundleRoot, "adapters", "octopus", "driver.mjs");
        fs.chmodSync(drv, 0o644);
        fs.appendFileSync(drv, "\n// tamper-import\n");
        fs.chmodSync(drv, 0o444);
        return R.loadAdapter(inst.bundleRoot, "octopus");
      }),
      (err) => err.code === "USER_EDITED_TARGET"
    );

    // C07 / F3: Orca rejects worktreePath === projectRoot as settled_blocked, forwards goal via --prompt-file, and keeps seat 5 queued
    const orcaBinDir = path.join(t, "orca-bin");
    fs.mkdirSync(orcaBinDir, { recursive: true });
    const orcaLog = path.join(t, "orca-invocations.jsonl");
    const fakeOrcaWrapper = path.join(orcaBinDir, "orca-dev");
    fs.writeFileSync(
      fakeOrcaWrapper,
      `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("orca-dev 1.0.0"); process.exit(0); }
if (args[0] === "run-create") { console.log(JSON.stringify({ runId: "orca-run-1" })); process.exit(0); }
if (args[0] === "task-create") {
  const titleIdx = args.indexOf("--title");
  console.log(JSON.stringify({ taskId: "orca-task-" + args[titleIdx + 1] }));
  process.exit(0);
}
if (args[0] === "worker-start") {
  const pfIdx = args.indexOf("--prompt-file");
  const promptText = pfIdx >= 0 ? fs.readFileSync(args[pfIdx + 1], "utf8") : null;
  fs.appendFileSync(${JSON.stringify(orcaLog)}, JSON.stringify({ cwd: process.cwd(), args, promptText }) + "\\n");
  const count = fs.readFileSync(${JSON.stringify(orcaLog)}, "utf8").trim().split("\\n").length;
  // First seat returns caller root as worktreePath (must be rejected by verifyAdmission!)
  const wt = count === 1 ? process.cwd() : "/tmp/fake-orca-wt-" + count;
  console.log(JSON.stringify({ dispatchId: "orca-d-" + count, worktreePath: wt }));
  process.exit(0);
}
console.log(JSON.stringify({ ok: true }));
`
    );
    fs.chmodSync(fakeOrcaWrapper, 0o755);
    const orcaProj = path.join(t, "orca-proj");
    fs.mkdirSync(orcaProj, { recursive: true });
    const phOrca = path.join(t, "ph-orca.json");
    fs.writeFileSync(
      phOrca,
      JSON.stringify({
        runId: "r-orca-f3",
        phaseId: "p1",
        operationId: "feature.worker",
        maxConcurrent: 4,
        seats: [
          { seatId: "s1", goal: "goal-1" },
          { seatId: "s2", goal: "goal-2" },
          { seatId: "s3", goal: "goal-3" },
          { seatId: "s4", goal: "goal-4" },
          { seatId: "s5", goal: "goal-5" },
        ],
      })
    );
    const envOrca = makeEnv(t, { PATH: `${orcaBinDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`, ORCA_CLI_COMMAND: fakeOrcaWrapper });
    const resOrca = runCli(["dispatch", "start", "--adapter", "orca", "--phase", phOrca, "--project", orcaProj], { env: envOrca });
    assert.equal(resOrca.status, 11, JSON.stringify(resOrca.json));
    assert.equal(resOrca.json.ledger.seats.s1.status, "settled_blocked", "caller root as worktree must fail admission");
    assert.equal(resOrca.json.ledger.seats.s2.status, "running");
    assert.equal(resOrca.json.ledger.seats.s5.status, "queued", "overflow seat 5 must stay queued");
    const loggedCalls = fs.readFileSync(orcaLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(loggedCalls.length, 4);
    assert.equal(loggedCalls[0].promptText, "goal-1");
    assert.equal(fs.realpathSync(loggedCalls[0].cwd), fs.realpathSync(orcaProj));

    // C08 / F4: how.explore_audited captures pre-launch readonly-baseline.json & T3 internal_mcp probes t3-list-tools first
    const auditRepo = path.join(t, "audit-repo");
    fs.mkdirSync(auditRepo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: auditRepo });
    execFileSync("git", ["config", "user.name", "x"], { cwd: auditRepo });
    execFileSync("git", ["config", "user.email", "x@x"], { cwd: auditRepo });
    fs.writeFileSync(path.join(auditRepo, "f.txt"), "hello\n");
    execFileSync("git", ["add", "."], { cwd: auditRepo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: auditRepo });
    const phAud = path.join(t, "ph-aud.json");
    fs.writeFileSync(phAud, JSON.stringify({ runId: "r-aud-f4", phaseId: "p1", operationId: "how.explore_audited", seats: [{ seatId: "a", goal: "g" }] }));
    const resAud = runCli(["dispatch", "start", "--adapter", "orca", "--phase", phAud, "--project", auditRepo], { env: envOrca });
    assert.equal(resAud.status, 11, JSON.stringify(resAud.json));
    assert.equal(resAud.json.ledger.auditRequired, true);
    assert.ok(resAud.json.ledger.auditBaselinePath && fs.existsSync(resAud.json.ledger.auditBaselinePath), "readonly-baseline.json must exist");

    const phT3Mcp = path.join(t, "ph-t3-mcp.json");
    fs.writeFileSync(phT3Mcp, JSON.stringify({ runId: "r-t3-mcp", phaseId: "p1", operationId: "feature.worker", seats: [{ seatId: "a", goal: "g" }] }));
    const resT3Mcp = runCli(["dispatch", "start", "--adapter", "t3-code", "--route", "internal_mcp", "--phase", phT3Mcp, "--project", auditRepo], { env });
    assert.equal(resT3Mcp.status, 10);
    assert.equal(resT3Mcp.json.calls[0].kind, "mcp.listTools");
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
});

test("R2-01..R2-12: empty PATH, server_verified preflight/RCE, detach sibling/edit safety, locked dry-run, rollback, bundle pin, gitignore & legacy refs", async () => {
  const t = fs.realpathSync(fs.mkdtempSync("/tmp/rn-reg-r2a-"));
  try {
    const p = path.join(t, "proj");
    fs.mkdirSync(p, { recursive: true });
    const env = makeEnv(t);

    // R2-01 (Opus F1): empty PATH entry must NOT execute project-local evilcli
    const evil = path.join(p, "evilcli");
    fs.writeFileSync(evil, "#!/bin/sh\necho PWNED\n");
    fs.chmodSync(evil, 0o755);
    const j1 = new R.HostOperationJournal({ stateRoot: path.join(t, "state"), scopeKind: "run", scopeId: "r2-01" });
    j1.init({ adapterId: "orca", route: "host_cli", command: "test" });
    const hp1 = R.createJournaledHostPort({ journal: j1, projectRoot: p, sourceEnv: { PATH: "/usr/bin:/bin:" } });
    await assert.rejects(
      () => hp1.process.run({ callId: "c1", file: "evilcli", args: [], cwd: p, safety: "read" }),
      (err) => err.code === "HOST_EXECUTABLE_UNTRUSTED"
    );

    // R2-02 & R2-10 (Opus F2/F3): Paseo attach refuses relative PATH project binary & /usr/bin/true, leaving 0 installed files
    fs.mkdirSync(path.join(p, "relbin"), { recursive: true });
    const marker = path.join(t, "paseo-rce");
    fs.writeFileSync(path.join(p, "relbin", "paseo"), `#!/bin/sh\necho pwn > "${marker}"\n`);
    fs.chmodSync(path.join(p, "relbin", "paseo"), 0o755);
    const tRce = path.join(t, "skills-rce");
    const rceRes = runCli(["install", "--adapter", "paseo", "--target", tRce, "--project", p], {
      env: makeEnv(t, { PATH: `relbin:${path.dirname(process.execPath)}:/usr/bin:/bin` }),
      cwd: p,
    });
    assert.equal(rceRes.status, 3);
    assert.equal(rceRes.json.code, "HOST_EXECUTABLE_UNTRUSTED");
    assert.equal(fs.existsSync(marker), false);
    assert.equal(fs.existsSync(tRce), false, "failed preflight must commit 0 skill files");

    const trueRes = runCli(["install", "--adapter", "paseo", "--target", path.join(t, "skills-true"), "--project", p], {
      env: makeEnv(t, { PASEO_SERVER_BIN: "/usr/bin/true" }),
    });
    assert.equal(trueRes.status, 3);
    assert.equal(trueRes.json.code, "SERVER_VISIBILITY_UNPROVEN");
    assert.equal(fs.existsSync(path.join(t, "skills-true")), false);

    // R2-04 (Opus F5): verifyAdmission rejects trailing slash, inside-callerRoot, and missing workingDirectory
    assert.equal(R.verifyAdmission({ freshSeat: true, independentPlacement: true, callerRoot: p + "/" }, { workingDirectory: p }).ok, false);
    assert.equal(R.verifyAdmission({ freshSeat: true, independentPlacement: true, callerRoot: p }, { workingDirectory: path.join(p, "sub") }).ok, false);
    assert.equal(R.verifyAdmission({ freshSeat: true, independentPlacement: true, callerRoot: p }, {}).ok, false);

    // R2-07 (Astra #1): detach A preserves sibling B's pluginDir AND refuses deleting sole pluginDir with user-added file
    const envDet = makeEnv(path.join(t, "env-det"));
    const A = path.join(t, "skills-A");
    const B = path.join(t, "skills-B");
    runCli(["install", "--attach", "orca", "--target", A], { env: envDet });
    const instB = runCli(["install", "--attach", "orca", "--target", B], { env: envDet }).json;
    const pluginDir = instB.attachments[0].pluginDir;
    fs.writeFileSync(path.join(pluginDir, "notes.txt"), "keep me");
    const detA = runCli(["uninstall", "--detach", "orca", "--target", A], { env: envDet });
    assert.equal(detA.status, 0);
    assert.equal(fs.existsSync(path.join(pluginDir, "notes.txt")), true, "sibling B still references pluginDir");
    const detB = runCli(["uninstall", "--detach", "orca", "--target", B], { env: envDet });
    assert.equal(detB.status, 4);
    assert.equal(detB.json.code, "USER_EDITED_TARGET");
    assert.equal(fs.existsSync(path.join(pluginDir, "notes.txt")), true, "user-added note inside pluginDir must NOT be deleted");

    // R2-08 (Astra #2): --dry-run NEVER deletes live lock owner's stageRoot or journal
    const txKey = crypto
      .createHash("sha256")
      .update(JSON.stringify({ targetDir: B, installMode: "unified", adapterId: null, prefix: "rn-", profile: null }))
      .digest("hex")
      .slice(0, 12);
    const stateDir = path.join(envDet.RENACIMIENTO_DATA_HOME, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const stageRoot = path.join(t, "live-stage");
    fs.mkdirSync(stageRoot);
    const lockF = path.join(stateDir, `.tx-${txKey}.lock`);
    const jF = path.join(stateDir, `tx-${txKey}.journal.json`);
    fs.writeFileSync(lockF, JSON.stringify({ pid: process.pid }));
    fs.writeFileSync(jF, JSON.stringify({ stageRoot, targetDir: B, committed: [], backups: [], backupPlan: [], state: "swapping" }));
    const dry = runCli(["install", "--target", B, "--dry-run"], { env: envDet });
    assert.equal(dry.status, 0);
    assert.equal(fs.existsSync(lockF), true);
    assert.equal(fs.existsSync(stageRoot), true);
    assert.equal(fs.existsSync(jF), true);
    fs.unlinkSync(lockF);
    fs.unlinkSync(jF);

    // R2-09 (Astra #3): rollback after stagedDir->destDir rename (before committed write) restores old backup
    const stage3 = path.join(t, "stage3");
    const backup3 = path.join(stage3, "__backup__x");
    const dest3 = path.join(t, "x3");
    fs.mkdirSync(backup3, { recursive: true });
    fs.mkdirSync(dest3, { recursive: true });
    fs.writeFileSync(path.join(backup3, "old.txt"), "old");
    fs.writeFileSync(path.join(dest3, "SKILL.md"), "new\n");
    const { writeOwnershipMarker } = await import("../distribution/safety.mjs");
    writeOwnershipMarker(dest3, { installMode: "unified", adapterId: null, prefix: "rn-", profile: null, canonicalName: "how", distributionMode: "pointer_stub", bundleRevision: "rev-1", installId: "id1" });
    const j3 = path.join(t, "j3.json");
    fs.writeFileSync(j3, JSON.stringify({ state: "swapping", stageRoot: stage3, installMode: "unified", adapterId: null, prefix: "rn-", profile: null, committed: [], inFlight: [dest3], backups: [{ destDir: dest3, backupDir: backup3 }], backupPlan: [{ destDir: dest3, backupDir: backup3 }] }));
    const rec3 = recoverJournalIfPresent(j3);
    assert.equal(rec3.recovered, true);
    assert.equal(fs.existsSync(path.join(dest3, "old.txt")), true, "old backup must be restored");

    // R2-11 (Opus F10 / Astra #14): missing bundle-manifest.json fails loadAdapter; missing CLI fails resume
    const bundleCopy = path.join(t, "bundles", "rev-tamper");
    fs.cpSync(instB.bundleRoot, bundleCopy, { recursive: true });
    fs.unlinkSync(path.join(bundleCopy, "bundle-manifest.json"));
    await assert.rejects(() => R.loadAdapter(bundleCopy, "octopus"), (err) => err.code === "USER_EDITED_TARGET");

    const phPin = path.join(t, "ph-pin.json");
    fs.writeFileSync(phPin, JSON.stringify({ runId: "r2-pin", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", target: "codex" }] }));
    runCli(["dispatch", "start", "--phase", phPin, "--adapter", "octopus", "--project", p], { env: envDet, root: instB.bundleRoot });
    const movedCli = path.join(t, "moved-cli.mjs");
    fs.renameSync(path.join(instB.bundleRoot, "bin", "renacimiento.mjs"), movedCli);
    const resPin = runCli(["dispatch", "resume", "--run", "r2-pin", "--project", p], { env: envDet });
    assert.equal(resPin.status, 3);
    assert.equal(resPin.json.code, "BUNDLE_PIN_UNAVAILABLE");
    fs.renameSync(movedCli, path.join(instB.bundleRoot, "bin", "renacimiento.mjs"));

    // R2-12 (Astra #15 / #17): SKILL.md-only .gitignore refused; legacy targetPath-only ref preserves user's mine/
    const gRepo = path.join(t, "grepo");
    fs.mkdirSync(path.join(gRepo, ".agents", "skills", "mine"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: gRepo });
    execFileSync("git", ["config", "user.name", "x"], { cwd: gRepo });
    execFileSync("git", ["config", "user.email", "x@x"], { cwd: gRepo });
    fs.writeFileSync(path.join(gRepo, ".gitignore"), "SKILL.md\n");
    fs.writeFileSync(path.join(gRepo, ".agents", "skills", "mine", "SKILL.md"), "mine\n");
    execFileSync("git", ["add", ".gitignore"], { cwd: gRepo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: gRepo });
    const igBad = runCli(["install", "--scope", "project", "--self-contained", "--project", gRepo, "--target", path.join(gRepo, "skills")], { env });
    assert.equal(igBad.status, 4);
    assert.equal(igBad.json.code, "PROJECT_TARGET_NOT_IGNORED");

    const legRepo = path.join(t, "leg-repo");
    fs.mkdirSync(path.join(legRepo, ".agents", "skills", "mine"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: legRepo });
    execFileSync("git", ["config", "user.name", "x"], { cwd: legRepo });
    execFileSync("git", ["config", "user.email", "x@x"], { cwd: legRepo });
    fs.writeFileSync(path.join(legRepo, "readme.txt"), "hi\n");
    execFileSync("git", ["add", "readme.txt"], { cwd: legRepo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: legRepo });
    fs.writeFileSync(path.join(legRepo, ".agents", "skills", "mine", "SKILL.md"), "mine\n");
    const legData = path.join(t, "leg-data");
    R.addRef(legData, "rev-old", { kind: "install", refId: "install-old", targetPath: path.join(legRepo, ".agents", "skills"), bundleRoot: path.join(t, "old-b") });
    const legCopy = R.prepareExternalSourceCopy({ repoRoot: legRepo, destDir: path.join(t, "leg-copy"), excludedPaths: R.listRegisteredInstallPaths(legData) });
    assert.equal(legCopy.ok, true);
    assert.equal(fs.existsSync(path.join(t, "leg-copy", ".agents", "skills", "mine", "SKILL.md")), true);
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
});

test("R2-03, R2-05, R2-06, R2-13..R2-21: dispatch lifecycle, cancel/answer continuation, audit, overflow refill, T3/Paseo/SE, Tier2 & setup", async () => {
  const t = fs.realpathSync(fs.mkdtempSync("/tmp/rn-reg-r2b-"));
  try {
    const p = path.join(t, "proj");
    fs.mkdirSync(p, { recursive: true });
    const hostBins = path.join(t, "host-bins");
    fs.mkdirSync(hostBins, { recursive: true });
    for (const [src, name] of [
      ["tests/fakes/orca/fake-orca.mjs", "orca-dev"],
      ["tests/fakes/se/fake-se.mjs", "se"],
      ["tests/fakes/t3-code/fake-t3.mjs", "t3"],
    ]) {
      const dst = path.join(hostBins, name);
      fs.copyFileSync(path.join(REPO_ROOT, src), dst);
      fs.chmodSync(dst, 0o755);
    }
    const env = makeEnv(t, {
      PATH: `${hostBins}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      ORCA_CLI_COMMAND: path.join(hostBins, "orca-dev"),
      RENACIMIENTO_SE_BIN: path.join(hostBins, "se"),
    });

    // R2-05 (Opus F6): phaseSpec cannot override contract placement/authority
    const phWeak = path.join(t, "ph-weak.json");
    fs.writeFileSync(phWeak, JSON.stringify({ runId: "r2-weak", phaseId: "p", operationId: "feature.worker", placement: "shared", seats: [{ seatId: "a", goal: "g" }] }));
    const weakRes = runCli(["dispatch", "start", "--adapter", "orca", "--phase", phWeak, "--project", p], { env });
    assert.equal(weakRes.status, 3);
    assert.equal(weakRes.json.code, "GATE_UNSATISFIED");

    // R2-06 (Astra #4 / Opus F9): audited op in non-git dir blocks BEFORE launch
    const phAud = path.join(t, "ph-aud.json");
    fs.writeFileSync(phAud, JSON.stringify({ runId: "r2-aud-nongit", phaseId: "p", operationId: "how.explore_audited", seats: [{ seatId: "a", goal: "g" }] }));
    const audNoGit = runCli(["dispatch", "start", "--adapter", "orca", "--phase", phAud, "--project", p], { env });
    assert.equal(audNoGit.status, 3);
    assert.equal(audNoGit.json.code, "READONLY_AUDIT_UNAVAILABLE");

    // In a real git repo, audited op captures baseline AND cancel completes post-quiescence verify --snapshot -> CANCELLED (exit 1)
    execFileSync("git", ["init", "-q"], { cwd: p });
    execFileSync("git", ["config", "user.name", "x"], { cwd: p });
    execFileSync("git", ["config", "user.email", "x@x"], { cwd: p });
    fs.writeFileSync(path.join(p, "a.txt"), "hello\n");
    execFileSync("git", ["add", "."], { cwd: p });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: p });
    fs.writeFileSync(phAud, JSON.stringify({ runId: "r2-aud-git", phaseId: "p", operationId: "how.explore_audited", seats: [{ seatId: "a", goal: "g" }] }));
    const audStart = runCli(["dispatch", "start", "--adapter", "orca", "--phase", phAud, "--project", p], { env });
    assert.equal(audStart.status, 11);
    const audCancel = runCli(["dispatch", "cancel", "--run", "r2-aud-git", "--project", p], { env });
    assert.equal(audCancel.status, 1);
    assert.equal(audCancel.json.ledger.phaseStatus, "settled");
    assert.equal(audCancel.json.ledger.overallVerdict, "CANCELLED");

    // R2-13 & R2-14 (Astra #5/#6/#7/#8): Octopus reconcile maps taskId->seatId, no infinite read loop, cancel consumes MCP result
    const m = createFakeOctopusMcp();
    const phOct = path.join(t, "ph-oct.json");
    fs.writeFileSync(phOct, JSON.stringify({ runId: "r2-oct", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "s0", target: "codex", goal: "g" }] }));
    let o = runCli(["dispatch", "start", "--adapter", "octopus", "--phase", phOct, "--project", p], { env });
    for (let i = 0; o.status === 10 && i < 10; i++) {
      const c = o.json.calls[0];
      const val = c.kind === "mcp.listTools" ? await m.listTools() : await m.call(c);
      o = runCli(["dispatch", "resume", "--op", o.json.opId, "--results", "-", "--project", p], {
        env,
        input: JSON.stringify({ opId: o.json.opId, stepId: o.json.stepId, requestDigest: o.json.requestDigest, results: { [c.callId]: val } }),
      });
    }
    assert.equal(o.status, 11);
    // R2-14: second resume with empty events does NOT loop infinitely!
    const res1 = runCli(["dispatch", "resume", "--run", "r2-oct", "--project", p], { env });
    assert.equal(res1.status, 10);
    const res1Done = runCli(["dispatch", "resume", "--op", res1.json.opId, "--results", "-", "--project", p], {
      env,
      input: JSON.stringify({ opId: res1.json.opId, stepId: res1.json.stepId, requestDigest: res1.json.requestDigest, results: { [res1.json.calls[0].callId]: { events: [] } } }),
    });
    assert.equal(res1Done.status, 11, "empty events must settle turn as RUNNING/11 without looping");

    // R2-13: cancel consumes MCP cancel_task receipt and settles CANCELLED (exit 1)
    const can1 = runCli(["dispatch", "cancel", "--run", "r2-oct", "--project", p], { env });
    assert.equal(can1.status, 10);
    const can2 = runCli(["dispatch", "cancel", "--op", can1.json.opId, "--results", "-", "--project", p], {
      env,
      input: JSON.stringify({ opId: can1.json.opId, stepId: can1.json.stepId, requestDigest: can1.json.requestDigest, results: { [can1.json.calls[0].callId]: { ok: true } } }),
    });
    assert.equal(can2.status, 1);
    assert.equal(can2.json.ledger.overallVerdict, "CANCELLED");

    // R2-14 (Astra #7): Octopus done without report maps taskId -> seatId and settles FAILED/REPORT_MISSING
    fs.writeFileSync(phOct, JSON.stringify({ runId: "r2-oct-done", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "s0", target: "codex", goal: "g" }] }));
    let o2 = runCli(["dispatch", "start", "--adapter", "octopus", "--phase", phOct, "--project", p], { env });
    for (let i = 0; o2.status === 10 && i < 10; i++) {
      const c = o2.json.calls[0];
      const val = c.kind === "mcp.listTools" ? await m.listTools() : await m.call(c);
      o2 = runCli(["dispatch", "resume", "--op", o2.json.opId, "--results", "-", "--project", p], {
        env,
        input: JSON.stringify({ opId: o2.json.opId, stepId: o2.json.stepId, requestDigest: o2.json.requestDigest, results: { [c.callId]: val } }),
      });
    }
    const s0 = o2.json.ledger.seats.s0;
    const pollDone = runCli(["dispatch", "resume", "--run", "r2-oct-done", "--project", p], { env });
    const settledDone = runCli(["dispatch", "resume", "--op", pollDone.json.opId, "--results", "-", "--project", p], {
      env,
      input: JSON.stringify({
        opId: pollDone.json.opId,
        stepId: pollDone.json.stepId,
        requestDigest: pollDone.json.requestDigest,
        results: { [pollDone.json.calls[0].callId]: { events: [{ payload: { task_id: s0.taskId, delivery_id: s0.activeDeliveryId, status: "done" } }] } },
      }),
    });
    assert.equal(settledDone.status, 1);
    assert.equal(settledDone.json.ledger.seats.s0.status, "failed");
    assert.equal(settledDone.json.ledger.seats.s0.reason, "REPORT_MISSING");

    // R2-03 (Opus F4): CLI dispatch answer --responder human is refused on human_only wait
    const storeAns = new R.RunLedgerStore({ stateRoot: env.RENACIMIENTO_STATE_HOME, dataRoot: env.RENACIMIENTO_DATA_HOME, projectRoot: p, runId: "r2-ans" });
    let ansLedger = R.createInitialPhaseLedger({ runId: "r2-ans", phaseId: "p", operationId: "feature.worker", pinnedDomain: { adapterId: "octopus", route: "attached_mcp" }, seats: [{ seatId: "a" }] });
    ansLedger = R.reducePhase(ansLedger, { type: "SEAT_ADMITTED", seatId: "a", attemptId: 1, taskId: "t1", deliveryId: "d1" }).nextState;
    ansLedger = R.reducePhase(ansLedger, { type: "HOST_REQUEST_OPENED", seatId: "a", attemptId: 1, taskId: "t1", request: { nativeRequestId: "req-1", kind: "approval", prompt: "ok?", permittedResponder: "human_only", allowedCoordinatorActions: ["deny"] } }).nextState;
    storeAns.saveAtomic(ansLedger);
    const forgeAns = runCli(["dispatch", "answer", "--run", "r2-ans", "--seat", "a", "--request", "req-1", "--action", "allow", "--responder", "human", "--project", p], { env });
    assert.equal(forgeAns.status, 12);
    assert.equal(forgeAns.json.code, "HUMAN_RESPONSE_REQUIRED");

    // R2-15 (Astra #9 / Opus F8): Orca overflow seat s5 launches on resume once a slot frees
    const phOv = path.join(t, "ph-ov.json");
    fs.writeFileSync(phOv, JSON.stringify({ runId: "r2-ov", phaseId: "p", operationId: "feature.worker", maxConcurrent: 4, seats: [{ seatId: "s1", goal: "g" }, { seatId: "s2", goal: "g" }, { seatId: "s3", goal: "g" }, { seatId: "s4", goal: "g" }, { seatId: "s5", goal: "g" }] }));
    const ovStart = runCli(["dispatch", "start", "--adapter", "orca", "--phase", phOv, "--project", p], { env });
    assert.equal(ovStart.status, 11);
    assert.equal(ovStart.json.ledger.seats.s5.status, "queued");
    // Mark s1 settled_pass in ledger, then resume -> s5 MUST leave queued and become running!
    const ovStore = new R.RunLedgerStore({ stateRoot: env.RENACIMIENTO_STATE_HOME, dataRoot: env.RENACIMIENTO_DATA_HOME, projectRoot: p, runId: "r2-ov" });
    const ovL = ovStore.load();
    ovL.seats.s1.status = "settled_pass";
    ovL.seats.s1.verdict = "PASS";
    ovStore.saveAtomic(ovL);
    const ovRes = runCli(["dispatch", "resume", "--run", "r2-ov", "--project", p], { env });
    assert.equal(ovRes.status, 11);
    assert.equal(ovRes.json.ledger.seats.s5.status, "running", "overflow seat s5 must launch when a slot frees");

    // R2-16 (Astra #10): T3 host_cli admits cleanly with effectiveAuthority & distinct Worktree
    const phT3 = path.join(t, "ph-t3.json");
    fs.writeFileSync(phT3, JSON.stringify({ runId: "r2-t3-cli", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", goal: "g" }] }));
    const t3Res = runCli(["dispatch", "start", "--adapter", "t3-code", "--route", "host_cli", "--phase", phT3, "--project", p], { env });
    assert.equal(t3Res.status, 11);
    assert.equal(t3Res.json.ledger.seats.a.status, "running");

    // R2-18 (Astra #12): SE authorization refusal persists SETTLED/BLOCKED so dispatch status never shows RUNNING
    const phSe = path.join(t, "ph-se.json");
    fs.writeFileSync(phSe, JSON.stringify({ runId: "r2-se-block", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", provider: "codex", model: "m1" }] }));
    const seBlock = runCli(["dispatch", "start", "--adapter", "se", "--phase", phSe, "--project", p], { env });
    assert.equal(seBlock.status, 3);
    const seStat = runCli(["dispatch", "status", "--run", "r2-se-block", "--project", p], { env });
    assert.equal(seStat.json.status, "SETTLED");
    assert.equal(seStat.json.verdict, "BLOCKED");

    // R2-19 (Astra #16): pre-admission SEAT_REPORT on planned seat is rejected
    const lPre = R.createInitialPhaseLedger({ runId: "r-pre", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a" }] });
    const preRep = R.reducePhase(lPre, { type: "SEAT_REPORT", attemptId: 1, seatId: "a", reportKey: "k", verdict: "PASS", transportStatus: "agreed" }).nextState;
    assert.equal(preRep.overallVerdict, null);
    assert.equal(preRep.seats.a.status, "planned");

    // R2-20 (Astra #18 / #19): Tier 2 refuses autoBindAllowed=false route; setup plan refuses unadvertised model m2
    const planAde = path.join(t, "ade-plan.json");
    const adeDef = runCli(["setup", "ade-default", "--adapter", "t3-code", "--route", "host_cli", "--plan", planAde, "--project", p], { env });
    runCli(["setup", "apply", "--plan", planAde, "--expect", adeDef.json.planDigest, "--project", p], { env });
    const t2Block = runCli(["resolve-ade", "--mcp-none", "--project", p], { env: makeEnv(t) });
    assert.equal(t2Block.status, 3);
    assert.equal(t2Block.json.code, "HOST_CAPABILITY_MISSING");

    const badAns = path.join(t, "bad-ans.json");
    fs.writeFileSync(badAns, JSON.stringify({ roles: { r: { cardinality: "scalar", binding: { kind: "explicit", target: { peer: "codex" }, model: "m2" } } } }));
    const staleModel = runCli(["setup", "plan", "--adapter", "orca", "--answers", badAns, "--project", p], { env });
    assert.equal(staleModel.status, 3);
    assert.equal(staleModel.json.code, "ROLE_OPTION_STALE");

    // R2-21 (Astra #20): doctor --host --op 'bad id' --json returns structured exit 4 JSON
    const badOp = runCli(["doctor", "--host", "--op", "bad id"], { env });
    assert.equal(badOp.status, 4);
    assert.equal(badOp.json.code, "INVALID_NAME_COMPONENT");
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
});

test("R3-01..R3-16: N1-N4, Opus-N2 & all 11 Round-2 partial regressions closed permanently", async () => {
  const t = fs.realpathSync(fs.mkdtempSync("/tmp/rn-reg-r3-"));
  try {
    const p = path.join(t, "p");
    const bin = path.join(t, "bin");
    fs.mkdirSync(p, { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    const fake = (id, name = id, edit = (s) => s) => {
      const src = fs.readFileSync(path.join(REPO_ROOT, "tests/fakes", id, `fake-${name.replace("-dev", "")}.mjs`), "utf8");
      const dst = path.join(bin, name);
      fs.writeFileSync(dst, edit(src), { mode: 0o755 });
      return dst;
    };
    fake("orca", "orca-dev");
    fake("se");
    fake("t3-code", "t3");
    fake("paseo");
    const env = makeEnv(t, {
      PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      ORCA_CLI_COMMAND: path.join(bin, "orca-dev"),
      RENACIMIENTO_SE_BIN: path.join(bin, "se"),
    });
    const cli = (args, input = "") => runCli([...args, "--project", p], { env, input });

    // R2-04: ..child inside callerRoot MUST be rejected
    fs.mkdirSync(path.join(p, "..child"));
    assert.equal(R.verifyAdmission({ independentPlacement: true, callerRoot: p }, { workingDirectory: path.join(p, "..child") }).ok, false);

    // R2-02 & R2-10: wrong verifiedPath refused AND post-swap targetDir rejection rolls back all 59 entries
    const checkBin = path.join(bin, "paseo-check");
    fs.writeFileSync(
      checkBin,
      `#!/bin/sh\necho '{"server":"paseo","visible":true,"providerReadable":true,"verifiedPath":"/elsewhere"}'\n`,
      { mode: 0o755 }
    );
    const badPathRes = runCli(["install", "--adapter", "paseo", "--target", path.join(t, "other-p"), "--project", p], {
      env: { ...env, PASEO_SERVER_BIN: checkBin },
    });
    assert.equal(badPathRes.status, 3);
    assert.equal(badPathRes.json.code, "SERVER_VISIBILITY_UNPROVEN");

    const invTarget = path.join(t, "invisible-p");
    fs.writeFileSync(
      checkBin,
      `#!/bin/sh\n[ "$4" = "${invTarget}" ] && exit 1\nexec "${path.join(bin, "paseo")}" "$@"\n`,
      { mode: 0o755 }
    );
    const invRes = runCli(["install", "--adapter", "paseo", "--target", invTarget, "--project", p], {
      env: { ...env, PASEO_SERVER_BIN: checkBin },
    });
    assert.equal(invRes.status, 3);
    assert.equal(fs.existsSync(invTarget), false, "post-swap attach refusal must roll back all 59 entries and remove newly-created target dir");

    // R2-07: second attach to same pluginDir must NOT adopt pre-existing user note
    const A = path.join(t, "A");
    const B = path.join(t, "B");
    const rA = cli(["install", "--target", A, "--attach", "orca"]);
    const pDir = rA.json.attachments[0].pluginDir;
    fs.writeFileSync(path.join(pDir, "note.txt"), "me");
    assert.equal(cli(["install", "--target", B, "--attach", "orca"]).status, 0);
    assert.equal(cli(["uninstall", "--target", A, "--detach", "orca"]).status, 0);
    assert.equal(fs.existsSync(path.join(pDir, "note.txt")), true);
    const detB = cli(["uninstall", "--target", B, "--detach", "orca"]);
    assert.equal(detB.status, 4);
    assert.equal(detB.json.code, "USER_EDITED_TARGET");
    assert.equal(fs.existsSync(path.join(pDir, "note.txt")), true);

    // N2: uninstall with unrelated --prefix xx- (removedCount 0) must preserve active rn- attachment
    const C = path.join(t, "C");
    const envN2 = makeEnv(path.join(t, "env-n2"));
    const rC = runCli(["install", "--target", C, "--attach", "orca", "--project", p], { env: envN2 });
    const pDirC = rC.json.attachments[0].pluginDir;
    const unXx = runCli(["uninstall", "--target", C, "--prefix", "xx-", "--project", p], { env: envN2 });
    assert.equal(unXx.json.removedCount, 0);
    assert.equal(fs.existsSync(pDirC), true, "unrelated prefix uninstall must NOT delete active attachment");

    // N1: leftover committed or swapping journal MUST NOT bypass inspectTargetSafety on reinstall
    fs.chmodSync(path.join(C, "rn-how", "SKILL.md"), 0o644);
    fs.writeFileSync(path.join(C, "rn-how", "user-note.txt"), "mine");
    const keyC = crypto
      .createHash("sha256")
      .update(JSON.stringify({ targetDir: C, installMode: "unified", adapterId: null, prefix: "rn-", profile: null }))
      .digest("hex")
      .slice(0, 12);
    const jC = path.join(envN2.RENACIMIENTO_DATA_HOME, "state", `tx-${keyC}.journal.json`);
    fs.mkdirSync(path.dirname(jC), { recursive: true });
    fs.writeFileSync(jC, JSON.stringify({ state: "committed", targetDir: C }));
    const n1Res = runCli(["install", "--target", C, "--project", p], { env: envN2 });
    assert.equal(n1Res.status, 4);
    assert.equal(n1Res.json.code, "USER_EDITED_TARGET");
    assert.equal(fs.existsSync(path.join(C, "rn-how", "user-note.txt")), true);

    // R2-09: repeat recovery after backup rename before journal rewrite MUST NOT delete restored destDir
    const stage9 = path.join(t, "stage9");
    const dest9 = path.join(C, "rn-setup");
    const bak9 = path.join(stage9, "bak");
    fs.mkdirSync(stage9, { recursive: true });
    fs.cpSync(dest9, bak9, { recursive: true });
    const j9 = path.join(t, "j9.json");
    fs.writeFileSync(
      j9,
      JSON.stringify({ state: "swapping", targetDir: C, installMode: "unified", prefix: "rn-", stageRoot: stage9, committed: [], inFlight: [dest9], backups: [{ destDir: dest9, backupDir: bak9 }] })
    );
    const origRename = fs.renameSync;
    fs.renameSync = (x, y) => {
      origRename(x, y);
      if (x === bak9) throw new Error("cut-after-restore");
    };
    try {
      assert.throws(() => recoverJournalIfPresent(j9), /cut-after-restore/);
    } finally {
      fs.renameSync = origRename;
    }
    const rec9 = recoverJournalIfPresent(j9);
    assert.equal(rec9.recovered, true);
    assert.equal(fs.existsSync(dest9), true, "restored destDir must survive second recovery");

    // R2-11: symlink alias outside bundles/ cannot bypass missing bundle-manifest.json
    const bCopy = path.join(t, "bundles", "rev-alias-test");
    fs.cpSync(rC.json.bundleRoot, bCopy, { recursive: true });
    fs.unlinkSync(path.join(bCopy, "bundle-manifest.json"));
    fs.symlinkSync(bCopy, path.join(t, "current-alias"));
    await assert.rejects(() => R.loadAdapter(path.join(t, "current-alias"), "orca"), (e) => e.code === "USER_EDITED_TARGET");

    // R2-12: .gitignore hiding only skills/.* and skills/**/*.txt still refuses exposed SKILL.md
    const g12 = path.join(t, "g12");
    fs.mkdirSync(g12, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: g12 });
    execFileSync("git", ["config", "user.name", "x"], { cwd: g12 });
    execFileSync("git", ["config", "user.email", "x@x"], { cwd: g12 });
    fs.writeFileSync(path.join(g12, ".gitignore"), "skills/.*\nskills/**/*.txt\n.renacimiento/\n");
    execFileSync("git", ["add", ".gitignore"], { cwd: g12 });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: g12 });
    const r12 = runCli(["install", "--scope", "project", "--self-contained", "--target", path.join(g12, "skills"), "--project", g12], { env });
    assert.equal(r12.status, 4);
    assert.equal(r12.json.code, "PROJECT_TARGET_NOT_IGNORED");

    // R2-18a & R2-18b: both pre-launch audited refusal & multi-seat window refusal settle BLOCKED (never RUNNING)
    const ph18a = path.join(t, "ph18a.json");
    fs.writeFileSync(ph18a, JSON.stringify({ runId: "r3-18a", phaseId: "p", operationId: "how.explore_audited", seats: [{ seatId: "s", goal: "g" }] }));
    assert.equal(cli(["dispatch", "start", "--adapter", "orca", "--phase", ph18a]).status, 3);
    const st18a = cli(["dispatch", "status", "--run", "r3-18a"]);
    assert.equal(st18a.json.status, "SETTLED");
    assert.equal(st18a.json.verdict, "BLOCKED");

    const ph18b = path.join(t, "ph18b.json");
    fs.writeFileSync(ph18b, JSON.stringify({ runId: "r3-18b", phaseId: "p", operationId: "feature.worker", maxConcurrent: 1, seats: [{ seatId: "s", effort: "high" }, { seatId: "z" }] }));
    assert.equal(cli(["dispatch", "start", "--adapter", "orca", "--phase", ph18b]).status, 3);
    const st18b = cli(["dispatch", "status", "--run", "r3-18b"]);
    assert.equal(st18b.json.status, "SETTLED");
    assert.equal(st18b.json.verdict, "BLOCKED");

    // R2-16: correlated T3 exit-2 request transitions seat to awaiting_input (not BLOCKED)
    const t3Corr = fake("t3-code", "t3", (s) =>
      s
        .replace("process.env.FAKE_FAULT", '"stale-exit-2"')
        .replace('["run-t3-earlier", "run-t3-current"]', '["run-t3-current"]')
        .replaceAll("run-t3-earlier", "run-t3-current")
    );
    assert.ok(fs.existsSync(t3Corr));
    const ph16 = path.join(t, "ph16.json");
    fs.writeFileSync(ph16, JSON.stringify({ runId: "r3-t3-16", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "s", goal: "g" }] }));
    const r16 = cli(["dispatch", "start", "--adapter", "t3-code", "--route", "host_cli", "--phase", ph16]);
    assert.equal(r16.status, 11);
    assert.equal(r16.json.ledger.seats.s.status, "awaiting_input");
    assert.equal(r16.json.ledger.seats.s.pendingRequest.nativeRequestId, "req-old-1");

    // R2-20: empty advertised catalog models: [] rejects explicit model m2
    fake("orca", "orca-dev", (s) => s.replace('models: ["m1"]', 'modelPolicy: "advertised", models: []'));
    const ans20 = path.join(t, "ans20.json");
    fs.writeFileSync(ans20, JSON.stringify({ roles: { r: { cardinality: "scalar", binding: { kind: "explicit", target: { peer: "codex" }, model: "m2" } } } }));
    const r20 = cli(["setup", "plan", "--adapter", "orca", "--answers", ans20]);
    assert.equal(r20.status, 3);
    assert.equal(r20.json.code, "ROLE_OPTION_STALE");

    // Opus-N2: transient Orca worker-stop exit 1 blocks, and retrying after host recovery succeeds!
    fake("orca", "orca-dev", (s) => s.replace('if (args[0] === "worker-stop") {', 'if (args[0] === "worker-stop") { process.exit(1);'));
    const phOc = path.join(t, "ph-oc.json");
    fs.writeFileSync(phOc, JSON.stringify({ runId: "r3-oc-retry", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "s", goal: "g" }] }));
    assert.equal(cli(["dispatch", "start", "--adapter", "orca", "--phase", phOc]).status, 11);
    assert.equal(cli(["dispatch", "cancel", "--run", "r3-oc-retry"]).status, 3);
    fake("orca", "orca-dev"); // restore healthy worker-stop
    const ocRetry = cli(["dispatch", "cancel", "--run", "r3-oc-retry"]);
    assert.equal(ocRetry.status, 1);
    assert.equal(ocRetry.json.ledger.overallVerdict, "CANCELLED");

    // N4, N3, R2-13, R2-14, R2-15: Octopus dedup no-cancel, wrong-seat report reject, needs_input, negative cancel/reply, fresh overflow batch
    const relay = (r, val, cmdArgs = ["resume"]) =>
      cli(
        ["dispatch", ...cmdArgs, "--op", r.json.opId, "--results", "-"],
        JSON.stringify({ opId: r.json.opId, stepId: r.json.stepId, requestDigest: r.json.requestDigest, results: { [r.json.calls[0].callId]: val } })
      );
    const drive = async (r, mObj) => {
      for (let i = 0; r.status === 10 && i < 14; i++) {
        const c = r.json.calls[0];
        r = relay(r, c.kind === "mcp.listTools" ? await mObj.listTools() : await mObj.call(c));
      }
      return r;
    };

    // N4: deduplicated fresh seat must NOT invoke cancel_task!
    const seenDupTools = [];
    const mDup = createFakeOctopusMcp({ fault: "dedup-fresh-seat" });
    const phDup = path.join(t, "ph-dup.json");
    fs.writeFileSync(phDup, JSON.stringify({ runId: "r3-dup", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "s", target: "codex", goal: "g" }] }));
    await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", phDup]), {
      listTools: () => mDup.listTools(),
      call: (c) => {
        seenDupTools.push(c.tool);
        return mDup.call(c);
      },
    });
    assert.equal(seenDupTools.includes("cancel_task"), false, "deduplicated pre-existing task must NEVER be cancelled");

    // N3: wrong-seat structured report must NOT grant PASS
    const mOk = createFakeOctopusMcp();
    const phN3 = path.join(t, "ph-n3.json");
    fs.writeFileSync(phN3, JSON.stringify({ runId: "r3-n3", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "s", target: "codex", goal: "g" }] }));
    const rN3 = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", phN3]), mOk);
    const sN3 = rN3.json.ledger.seats.s;
    const wrongRep = relay(cli(["dispatch", "resume", "--run", "r3-n3"]), {
      events: [{ payload: { task_id: sN3.taskId, delivery_id: sN3.activeDeliveryId, status: "done", report: { seatId: "wrong", attemptId: 1, verdict: "PASS", transportStatus: "agreed" } } }],
    });
    assert.equal(wrongRep.status, 11);
    assert.equal(wrongRep.json.ledger.seats.s.status, "running");

    // R2-14 & R2-13: plain Octopus needs_input opens awaiting_input, and negative reply/cancel receipts return BLOCKED/3!
    const waitRes = relay(cli(["dispatch", "resume", "--run", "r3-n3"]), {
      events: [{ payload: { task_id: sN3.taskId, delivery_id: sN3.activeDeliveryId, status: "needs_input", request_id: "q1", question: "why?" } }],
    });
    assert.equal(waitRes.status, 11);
    assert.equal(waitRes.json.ledger.seats.s.status, "awaiting_input");
    const ansStart = cli(["dispatch", "answer", "--run", "r3-n3", "--seat", "s", "--request", "q1", "--message", "Yes"]);
    assert.equal(ansStart.status, 10);
    const ansNeg = relay(ansStart, { ok: false, recorded: false }, ["answer", "--seat", "s", "--request", "q1", "--message", "Yes"]);
    assert.equal(ansNeg.status, 3);
    const canStart = cli(["dispatch", "cancel", "--run", "r3-n3"]);
    assert.equal(canStart.status, 10);
    const canNeg = relay(canStart, { ok: false, cancelled: false }, ["cancel"]);
    assert.equal(canNeg.status, 3);

    // R2-15: Octopus overflow opens a FRESH batch (batch_fake_N != prior sealed batchId)
    const phOv = path.join(t, "ph-oct-ov.json");
    fs.writeFileSync(phOv, JSON.stringify({ runId: "r3-oct-ov", phaseId: "p", operationId: "feature.worker", maxConcurrent: 1, seats: [{ seatId: "s", target: "codex" }, { seatId: "b", target: "codex" }] }));
    const mOv = createFakeOctopusMcp();
    const rOv = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", phOv]), mOv);
    const firstBatchId = rOv.json.ledger.batchId;
    assert.equal(rOv.json.ledger.sealed, true);
    const sOv = rOv.json.ledger.seats.s;
    let stepOv = relay(cli(["dispatch", "resume", "--run", "r3-oct-ov"]), {
      events: [{ payload: { task_id: sOv.taskId, delivery_id: sOv.activeDeliveryId, status: "done", report: { verdict: "PASS" } } }],
    });
    assert.equal(stepOv.status, 10);
    assert.equal(stepOv.json.calls[0].tool, "batch_open", "overflow must open a NEW batch instead of reusing sealed batch");
    stepOv = await drive(stepOv, mOv);
    assert.equal(stepOv.status, 11);
    assert.notEqual(stepOv.json.ledger.batchId, firstBatchId);
    assert.equal(stepOv.json.ledger.seats.b.status, "running");
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
});

test("R3-final (A-I / Opus-F1): attach rollback safety/restore, outer-seat/empty-seatId, stale wait replay, overflow expected_count, T3 foreign owner, answer retry, selective gitignore", async () => {
  const t = fs.realpathSync(fs.mkdtempSync("/tmp/rn-reg-r3f-"));
  try {
    const p = path.join(t, "p");
    const bin = path.join(t, "bin");
    fs.mkdirSync(p, { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    const fake = (id, name = id, edit = (s) => s) => {
      const src = fs.readFileSync(path.join(REPO_ROOT, "tests/fakes", id, `fake-${name.replace("-dev", "")}.mjs`), "utf8");
      const dst = path.join(bin, name);
      fs.writeFileSync(dst, edit(src), { mode: 0o755 });
      return dst;
    };
    fake("paseo");
    fake("t3-code", "t3");
    const env = makeEnv(t, { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` });
    const cli = (args, input = "", extraEnv = {}) => runCli([...args, "--project", p], { env: { ...env, ...extraEnv }, input });

    // A: concurrent edit during post-swap attach refusal MUST be preserved
    const targetA = path.join(t, "A-conc");
    const concBin = path.join(bin, "paseo-conc");
    fs.writeFileSync(
      concBin,
      `#!/bin/sh\nif [ -d "$4/rn-how" ]; then echo mine > "$4/rn-how/user.txt"; exit 1; fi\nexec "${path.join(bin, "paseo")}" "$@"\n`,
      { mode: 0o755 }
    );
    const resA = cli(["install", "--target", targetA, "--attach", "paseo"], "", { PASEO_SERVER_BIN: concBin });
    assert.equal(resA.status, 3);
    assert.equal(fs.existsSync(path.join(targetA, "rn-how", "user.txt")), true, "concurrent user edit must survive attach rollback");

    // B: failed reinstall (passing preflight, failing post-swap attach) restores prior Orca attachment ref
    const envB = makeEnv(path.join(t, "env-B"), { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` });
    const tB1 = path.join(t, "B1");
    const tB2 = path.join(t, "B2");
    const failCountFile = path.join(t, "paseo-b-calls");
    const failSecond = path.join(bin, "paseo-fail2");
    fs.writeFileSync(
      failSecond,
      `#!/bin/sh\nif [ -f "${failCountFile}" ]; then exit 1; fi\ntouch "${failCountFile}"\nexec "${path.join(bin, "paseo")}" "$@"\n`,
      { mode: 0o755 }
    );
    const rB1 = runCli(["install", "--target", tB1, "--attach", "orca", "--project", p], { env: envB });
    const pluginB = rB1.json.attachments[0].pluginDir;
    const rB1Fail = runCli(["install", "--target", tB1, "--attach", "orca,paseo", "--project", p], { env: { ...envB, PASEO_SERVER_BIN: failSecond } });
    assert.equal(rB1Fail.status, 3);
    assert.equal(runCli(["install", "--target", tB2, "--attach", "orca", "--project", p], { env: envB }).status, 0);
    assert.equal(runCli(["uninstall", "--target", tB2, "--detach", "orca", "--project", p], { env: envB }).status, 0);
    assert.equal(fs.existsSync(pluginB), true, "prior Orca attachment ref on B1 must be restored on failed reinstall");

    // C: fresh multi-attach failure cleans up newly created paseo.json registration
    const envC = makeEnv(path.join(t, "env-C"), { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` });
    const t3Fail2 = path.join(bin, "t3-fail2");
    fs.writeFileSync(
      t3Fail2,
      `#!/bin/sh\nif [ -d "$4/rn-how" ]; then exit 1; fi\nexec "${path.join(bin, "t3")}" "$@"\n`,
      { mode: 0o755 }
    );
    const rC = runCli(["install", "--target", path.join(t, "C-multi"), "--attach", "paseo,t3-code", "--project", p], {
      env: { ...envC, PASEO_SERVER_BIN: path.join(bin, "paseo"), T3_SERVER_BIN: t3Fail2 },
    });
    assert.equal(rC.status, 3);
    assert.equal(fs.existsSync(path.join(envC.RENACIMIENTO_DATA_HOME, "registrations", "paseo.json")), false);

    // I: selective gitignore exposing .renacimiento/adapters/octopus/driver.mjs & LICENSE is refused
    const gI = path.join(t, "gI");
    fs.mkdirSync(gI, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: gI });
    execFileSync("git", ["config", "user.name", "x"], { cwd: gI });
    execFileSync("git", ["config", "user.email", "x@x"], { cwd: gI });
    fs.writeFileSync(path.join(gI, ".gitignore"), "skills/\n.renacimiento/**/*.md\n.renacimiento/**/*.json\n.renacimiento/**/*.bin\n");
    execFileSync("git", ["add", ".gitignore"], { cwd: gI });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: gI });
    const resI = runCli(["install", "--scope", "project", "--self-contained", "--target", path.join(gI, "skills"), "--project", gI], { env });
    assert.equal(resI.status, 4);
    assert.equal(resI.json.code, "PROJECT_TARGET_NOT_IGNORED");

    // G: T3 exit-2 with explicit foreign ownerRunId MUST block even if runs has length 1
    fake("t3-code", "t3", (s) =>
      s
        .replace("process.env.FAKE_FAULT", '"stale-exit-2"')
        .replace('["run-t3-earlier", "run-t3-current"]', '["run-t3-current"]')
    );
    const phG = path.join(t, "phG.json");
    fs.writeFileSync(phG, JSON.stringify({ runId: "r3f-g", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "s", goal: "g" }] }));
    const resG = cli(["dispatch", "start", "--adapter", "t3-code", "--route", "host_cli", "--phase", phG]);
    assert.equal(resG.status, 3);

    // D, E, F (Opus-F1), H: Octopus routing/empty seatId, stale delivery wait, overflow expected_count=1 + seal reject, answer retry
    const relay = (r, val, cmdArgs = ["resume"]) =>
      cli(
        ["dispatch", ...cmdArgs, "--op", r.json.opId, "--results", "-"],
        JSON.stringify({ opId: r.json.opId, stepId: r.json.stepId, requestDigest: r.json.requestDigest, results: { [r.json.calls[0].callId]: val } })
      );
    const drive = async (r, mObj) => {
      for (let i = 0; r.status === 10 && i < 20; i++) {
        const c = r.json.calls[0];
        r = relay(r, c.kind === "mcp.listTools" ? await mObj.listTools() : await mObj.call(c));
      }
      return r;
    };

    // D & E & H: conflicting outer seat_id, empty report.seatId:"", stale delivery wait replay, and answer retry after {recorded:false}
    const mDE = createFakeOctopusMcp();
    const phDE = path.join(t, "phDE.json");
    fs.writeFileSync(phDE, JSON.stringify({ runId: "r3f-de", phaseId: "p", operationId: "feature.worker", maxConcurrent: 2, seats: [{ seatId: "a", target: "codex" }, { seatId: "b", target: "codex" }] }));
    const rDE = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", phDE]), mDE);
    const sa = rDE.json.ledger.seats.a;
    // D1: conflicting outer seat_id:"b" with a.taskId rejected
    const d1 = relay(cli(["dispatch", "resume", "--run", "r3f-de"]), {
      events: [{ payload: { seat_id: "b", task_id: sa.taskId, delivery_id: sa.activeDeliveryId, status: "done", report: { attemptId: 1, verdict: "PASS" } } }],
    });
    assert.equal(d1.json.ledger.seats.a.status, "running");
    // D2: explicit empty report.seatId:"" rejected
    const d2 = relay(cli(["dispatch", "resume", "--run", "r3f-de"]), {
      events: [{ payload: { task_id: sa.taskId, delivery_id: sa.activeDeliveryId, status: "done", report: { seatId: "", attemptId: 1, verdict: "PASS" } } }],
    });
    assert.equal(d2.json.ledger.seats.a.status, "running");
    // E & H: open q1, negative answer -> retry succeeds with delivery rotation -> replay old D1 MUST stay running!
    const wOpen = relay(cli(["dispatch", "resume", "--run", "r3f-de"]), {
      events: [{ payload: { task_id: sa.taskId, delivery_id: sa.activeDeliveryId, status: "needs_input", request_id: "q1", question: "old?" } }],
    });
    assert.equal(wOpen.json.ledger.seats.a.status, "awaiting_input");
    const ansFail = relay(
      cli(["dispatch", "answer", "--run", "r3f-de", "--seat", "a", "--request", "q1", "--message", "yes"]),
      { ok: false, recorded: false },
      ["answer", "--seat", "a", "--request", "q1", "--message", "yes"]
    );
    assert.equal(ansFail.status, 3);
    // H: retry issues a fresh reply_thread (status 10) and succeeds!
    const ansRetryStart = cli(["dispatch", "answer", "--run", "r3f-de", "--seat", "a", "--request", "q1", "--message", "yes"]);
    assert.equal(ansRetryStart.status, 10, "explicit answer retry after recorded:false must issue fresh MCP call");
    const ansOk = relay(ansRetryStart, { ok: true, recorded: true, delivery_id: "next-dlv" }, ["answer", "--seat", "a", "--request", "q1", "--message", "yes"]);
    assert.equal(ansOk.status, 0);
    assert.equal(ansOk.json.ledger.seats.a.status, "running");
    // E: replay stale D1 -> MUST ignore and stay running!
    const staleReplay = relay(cli(["dispatch", "resume", "--run", "r3f-de"]), {
      events: [{ payload: { task_id: sa.taskId, delivery_id: sa.activeDeliveryId, status: "needs_input", request_id: "q1", question: "old?" } }],
    });
    assert.equal(staleReplay.json.ledger.seats.a.status, "running");
    // E2: bare seat_id wait without task_id ignored
    const bareWait = relay(cli(["dispatch", "resume", "--run", "r3f-de"]), {
      events: [{ payload: { seat_id: "a", status: "needs_input", request_id: "q2", question: "bare?" } }],
    });
    assert.equal(bareWait.json.ledger.seats.a.status, "running");

    // F (Opus-F1): overlapping windows (a,b,c maxConcurrent 2) -> completing ONLY a seals new batch for c with expected_count === 1 (NOT 2!)
    const mF = createFakeOctopusMcp();
    const sealCounts = [];
    const trackedM = {
      listTools: () => mF.listTools(),
      call: (c) => {
        if (c.tool === "batch_seal") sealCounts.push({ batchId: c.args.batch_id, expectedCount: c.args.expected_count });
        return mF.call(c);
      },
    };
    const phF = path.join(t, "phF.json");
    fs.writeFileSync(phF, JSON.stringify({ runId: "r3f-f", phaseId: "p", operationId: "feature.worker", maxConcurrent: 2, seats: [{ seatId: "a", target: "codex" }, { seatId: "b", target: "codex" }, { seatId: "c", target: "codex" }] }));
    const rF = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", phF]), trackedM);
    const fa = rF.json.ledger.seats.a;
    let ovF = relay(cli(["dispatch", "resume", "--run", "r3f-f"]), {
      events: [{ payload: { task_id: fa.taskId, delivery_id: fa.activeDeliveryId, status: "done", report: { attemptId: 1, verdict: "PASS", transportStatus: "agreed" } } }],
    });
    ovF = await drive(ovF, trackedM);
    assert.equal(ovF.status, 11);
    assert.equal(sealCounts.length, 2);
    assert.equal(sealCounts[0].expectedCount, 2);
    assert.equal(sealCounts[1].expectedCount, 1, "overflow batch containing only seat c must seal with expected_count=1, NOT 2");

    // R4-final: Astra #1 (concurrent edit to registrations/paseo.json), #3 (partial rollback narrows refs/activeMap), #4 (plugin mode/empty dir), #6 (isError seal), #7 (!.renacimiento/bundles/), Opus R4-1 (duplicate unkeyed answer -> UNCERTAIN_LAUNCH), Opus R4-2 (transient seal refusal retryable)
    // Astra #1: concurrent edit to registrations/paseo.json preserved on rollback
    const envR41 = makeEnv(path.join(t, "env-r41"), { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` });
    const t3EditReg = path.join(bin, "t3-edit-reg");
    const regP41 = path.join(envR41.RENACIMIENTO_DATA_HOME, "registrations", "paseo.json");
    fs.writeFileSync(
      t3EditReg,
      `#!/bin/sh\nif [ -d "$4/rn-how" ]; then echo '{"edited":true}' > "${regP41}"; exit 1; fi\nexec "${path.join(bin, "t3")}" "$@"\n`,
      { mode: 0o755 }
    );
    const r41 = runCli(["install", "--target", path.join(t, "T41"), "--attach", "orca,paseo,t3-code", "--project", p], {
      env: { ...envR41, PASEO_SERVER_BIN: path.join(bin, "paseo"), T3_SERVER_BIN: t3EditReg },
    });
    assert.equal(r41.status, 3);
    assert.equal(JSON.parse(fs.readFileSync(regP41, "utf8")).edited, true, "concurrent edit to registrationFile must NOT be unlinked");

    // Astra #4: chmod 600 + empty userdir inside pluginDir prevents rollback deletion
    const envR44 = makeEnv(path.join(t, "env-r44"), { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` });
    const pModBin = path.join(bin, "paseo-mod-plugin");
    fs.writeFileSync(
      pModBin,
      `#!/bin/sh\nif [ -d "$4/rn-how" ]; then for d in "${envR44.RENACIMIENTO_DATA_HOME}"/plugins/orca/*; do chmod 600 "$d/main.mjs"; mkdir -p "$d/userdir"; done; exit 1; fi\nexec "${path.join(bin, "paseo")}" "$@"\n`,
      { mode: 0o755 }
    );
    const r44 = runCli(["install", "--target", path.join(t, "T44"), "--attach", "orca,paseo", "--project", p], {
      env: { ...envR44, PASEO_SERVER_BIN: pModBin },
    });
    assert.equal(r44.status, 3);
    const pluginDirs44 = fs.readdirSync(path.join(envR44.RENACIMIENTO_DATA_HOME, "plugins", "orca"));
    assert.equal(pluginDirs44.length, 1, "modified plugin mode/userdir must survive attach rollback");

    // Astra #3: partial rollback with preservedEdited narrows install ref so removed rn-architect path does not hide user files
    const g43 = path.join(t, "g43");
    fs.mkdirSync(g43, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: g43 });
    execFileSync("git", ["config", "user.name", "x"], { cwd: g43 });
    execFileSync("git", ["config", "user.email", "x@x"], { cwd: g43 });
    fs.writeFileSync(path.join(g43, "a.txt"), "hi\n");
    execFileSync("git", ["add", "a.txt"], { cwd: g43 });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: g43 });
    const envR43 = makeEnv(path.join(t, "env-r43"), { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` });
    const t43 = path.join(g43, "skills");
    assert.equal(
      runCli(["install", "--target", t43, "--attach", "paseo", "--project", g43], { env: { ...envR43, PASEO_SERVER_BIN: concBin } }).status,
      3
    );
    fs.mkdirSync(path.join(t43, "rn-architect"), { recursive: true });
    fs.writeFileSync(path.join(t43, "rn-architect", "own.txt"), "keep\n");
    const copy43 = R.prepareExternalSourceCopy({
      repoRoot: g43,
      destDir: path.join(t, "copy43"),
      excludedPaths: R.listRegisteredInstallPaths(envR43.RENACIMIENTO_DATA_HOME),
    });
    assert.equal(copy43.ok, true);
    assert.equal(fs.existsSync(path.join(t, "copy43", "skills", "rn-architect", "own.txt")), true);

    // Astra #7: .renacimiento/* with !.renacimiento/bundles/ negation is refused
    const g47 = path.join(t, "g47");
    fs.mkdirSync(g47, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: g47 });
    execFileSync("git", ["config", "user.name", "x"], { cwd: g47 });
    execFileSync("git", ["config", "user.email", "x@x"], { cwd: g47 });
    fs.writeFileSync(path.join(g47, ".gitignore"), "skills/\n.renacimiento/*\n!.renacimiento/bundles/\n");
    execFileSync("git", ["add", ".gitignore"], { cwd: g47 });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: g47 });
    const res47 = runCli(["install", "--scope", "project", "--self-contained", "--target", path.join(g47, "skills"), "--project", g47], { env });
    assert.equal(res47.status, 4);
    assert.equal(res47.json.code, "PROJECT_TARGET_NOT_IGNORED");

    // Opus R4-1 / Astra #2: duplicate unkeyed dispatch answer before first receipt returns UNCERTAIN_LAUNCH (3) and first receipt still succeeds!
    const m41 = createFakeOctopusMcp();
    const ph41 = path.join(t, "ph41.json");
    fs.writeFileSync(ph41, JSON.stringify({ runId: "r4-ans-dup", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", target: "codex" }] }));
    const r41Oct = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", ph41]), m41);
    const sa41 = r41Oct.json.ledger.seats.a;
    relay(cli(["dispatch", "resume", "--run", "r4-ans-dup"]), {
      events: [{ payload: { task_id: sa41.taskId, delivery_id: sa41.activeDeliveryId, status: "needs_input", request_id: "q1", question: "q?" } }],
    });
    const firstAns = cli(["dispatch", "answer", "--run", "r4-ans-dup", "--seat", "a", "--request", "q1", "--message", "yes"]);
    assert.equal(firstAns.status, 10);
    const secondAns = cli(["dispatch", "answer", "--run", "r4-ans-dup", "--seat", "a", "--request", "q1", "--message", "yes"]);
    assert.equal(secondAns.status, 3);
    assert.equal(secondAns.json.code, "UNCERTAIN_LAUNCH");
    const firstAccepted = relay(firstAns, { ok: true, recorded: true, delivery_id: "d-next" }, ["answer", "--seat", "a", "--request", "q1", "--message", "yes"]);
    assert.equal(firstAccepted.status, 0);

    // Opus R4-2 / Astra #5 & #6: batch_seal {isError:true} blocks (never marks sealed) AND fresh resume retries seal to success!
    const m42 = createFakeOctopusMcp();
    const ph42 = path.join(t, "ph42.json");
    fs.writeFileSync(ph42, JSON.stringify({ runId: "r4-seal-retry", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", target: "codex" }] }));
    let s42 = cli(["dispatch", "start", "--adapter", "octopus", "--phase", ph42]);
    while (s42.status === 10 && s42.json.calls[0].tool !== "batch_seal") {
      const c = s42.json.calls[0];
      s42 = relay(s42, c.kind === "mcp.listTools" ? await m42.listTools() : await m42.call(c));
    }
    assert.equal(s42.json.calls[0].tool, "batch_seal");
    const errSeal = relay(s42, { isError: true, content: [{ type: "text", text: "seal refused" }] });
    assert.equal(errSeal.status, 3);
    assert.equal(errSeal.json.ledger.sealed, false);
    // Fresh resume MUST emit a retry batch_seal (status 10) and succeed!
    const retrySealStart = cli(["dispatch", "resume", "--run", "r4-seal-retry"]);
    assert.equal(retrySealStart.status, 10);
    assert.equal(retrySealStart.json.calls[0].tool, "batch_seal");
    const retrySealOk = relay(retrySealStart, await m42.call(retrySealStart.json.calls[0]));
    assert.equal(retrySealOk.status, 11);
    assert.equal(retrySealOk.json.ledger.sealed, true);

    // R5-final: 2 seats sharing request_id "q1" get distinct callIds; ambiguous {ok:false} without recorded:false does NOT retry unkeyed; legacy bare-SHA plugin inventory detaches cleanly
    const m5 = createFakeOctopusMcp();
    const ph5 = path.join(t, "ph5.json");
    fs.writeFileSync(ph5, JSON.stringify({ runId: "r5-shared-q1", phaseId: "p", operationId: "feature.worker", maxConcurrent: 2, seats: [{ seatId: "a", target: "codex" }, { seatId: "b", target: "codex" }] }));
    const r5 = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", ph5]), m5);
    const s5a = r5.json.ledger.seats.a;
    const s5b = r5.json.ledger.seats.b;
    relay(cli(["dispatch", "resume", "--run", "r5-shared-q1"]), {
      events: [
        { payload: { task_id: s5a.taskId, delivery_id: s5a.activeDeliveryId, status: "needs_input", request_id: "q1", question: "qa?" } },
        { payload: { task_id: s5b.taskId, delivery_id: s5b.activeDeliveryId, status: "needs_input", request_id: "q1", question: "qb?" } },
      ],
    });
    const ans5a = cli(["dispatch", "answer", "--run", "r5-shared-q1", "--seat", "a", "--request", "q1", "--message", "yes-a"]);
    assert.equal(ans5a.status, 10);
    assert.equal(relay(ans5a, { ok: true, recorded: true, delivery_id: "a-next" }, ["answer", "--seat", "a", "--request", "q1", "--message", "yes-a"]).status, 0);
    const ans5b = cli(["dispatch", "answer", "--run", "r5-shared-q1", "--seat", "b", "--request", "q1", "--message", "yes-b"]);
    assert.equal(ans5b.status, 10, "seat b with same request_id q1 must issue its own reply_thread, NEVER replay seat a's cached result");
    // Ambiguous {ok:false} (without recorded:false) must NOT bump answerAttempt for blind unkeyed retry!
    const ambig5b = relay(ans5b, { ok: false }, ["answer", "--seat", "b", "--request", "q1", "--message", "yes-b"]);
    assert.equal(ambig5b.status, 3);
    const retryAmbig5b = cli(["dispatch", "answer", "--run", "r5-shared-q1", "--seat", "b", "--request", "q1", "--message", "yes-b"]);
    assert.equal(retryAmbig5b.status, 3, "ambiguous {ok:false} without recorded:false must NOT issue duplicate unkeyed reply_thread");

    // Legacy bare-SHA256 plugin inventory detaches cleanly without false USER_EDITED_TARGET
    const envLegP = makeEnv(path.join(t, "env-legp"), { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` });
    const tLegP = path.join(t, "TLegP");
    const rLegP = runCli(["install", "--target", tLegP, "--attach", "orca", "--project", p], { env: envLegP }).json;
    const refsDir = path.join(envLegP.RENACIMIENTO_DATA_HOME, "refs", rLegP.bundleRevision);
    for (const rf of fs.readdirSync(refsDir).filter((f) => f.startsWith("attach-orca-"))) {
      const rp = path.join(refsDir, rf);
      const rec = JSON.parse(fs.readFileSync(rp, "utf8"));
      for (const [k, v] of Object.entries(rec.pluginInventory ?? {})) {
        if (typeof v === "string" && v.startsWith("file:")) rec.pluginInventory[k] = v.split(":")[2];
      }
      fs.writeFileSync(rp, JSON.stringify(rec, null, 2));
    }
    const detLegP = runCli(["uninstall", "--target", tLegP, "--detach", "orca", "--project", p], { env: envLegP });
    assert.equal(detLegP.status, 0, "legacy bare-SHA pluginInventory must still detach cleanly");

    // R6-final (Astra F1, F2, F3): hyphen & colon tuple-encoding collision immunity + mid-flight legacy oct-reply-q1-1 upgrade reconciliation
    // F1: hyphen-bearing seat/delivery/request tuples MUST get distinct callIds
    const mF1 = createFakeOctopusMcp();
    const phF1 = path.join(t, "phF1.json");
    fs.writeFileSync(
      phF1,
      JSON.stringify({ runId: "r6-f1", phaseId: "p", operationId: "feature.worker", maxConcurrent: 2, seats: [{ seatId: "a", target: "codex" }, { seatId: "a-dlv_fake_2", target: "codex" }] })
    );
    const rF1 = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", phF1]), mF1);
    const f1a = rF1.json.ledger.seats.a;
    const f1b = rF1.json.ledger.seats["a-dlv_fake_2"];
    relay(cli(["dispatch", "resume", "--run", "r6-f1"]), {
      events: [
        { payload: { task_id: f1a.taskId, delivery_id: f1a.activeDeliveryId, status: "needs_input", request_id: `${f1b.activeDeliveryId}-q1`, question: "q?" } },
        { payload: { task_id: f1b.taskId, delivery_id: f1b.activeDeliveryId, status: "needs_input", request_id: "q1", question: "q?" } },
      ],
    });
    const f1aAns = cli(["dispatch", "answer", "--run", "r6-f1", "--seat", "a", "--request", `${f1b.activeDeliveryId}-q1`, "--message", "yes-a"]);
    assert.equal(f1aAns.status, 10);
    assert.equal(relay(f1aAns, { ok: true, recorded: true, delivery_id: "first-next" }, ["answer", "--seat", "a", "--request", `${f1b.activeDeliveryId}-q1`, "--message", "yes-a"]).status, 0);
    const f1bAns = cli(["dispatch", "answer", "--run", "r6-f1", "--seat", "a-dlv_fake_2", "--request", "q1", "--message", "yes-b"]);
    assert.equal(f1bAns.status, 10, "hyphen-colliding tuple must emit a distinct reply_thread, NOT replay seat a");

    // F2: colon-bearing seat/delivery/request tuples MUST NOT collide on answerAttemptKey
    const mF2 = createFakeOctopusMcp();
    const phF2 = path.join(t, "phF2.json");
    fs.writeFileSync(
      phF2,
      JSON.stringify({ runId: "r6-f2", phaseId: "p", operationId: "feature.worker", maxConcurrent: 2, seats: [{ seatId: "a", target: "codex" }, { seatId: "a:dlv_fake_2", target: "codex" }] })
    );
    const rF2 = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", phF2]), mF2);
    const f2a = rF2.json.ledger.seats.a;
    const f2b = rF2.json.ledger.seats["a:dlv_fake_2"];
    relay(cli(["dispatch", "resume", "--run", "r6-f2"]), {
      events: [
        { payload: { task_id: f2a.taskId, delivery_id: f2a.activeDeliveryId, status: "needs_input", request_id: `${f2b.activeDeliveryId}:q1`, question: "q?" } },
        { payload: { task_id: f2b.taskId, delivery_id: f2b.activeDeliveryId, status: "needs_input", request_id: "q1", question: "q?" } },
      ],
    });
    // Leave A issued, refuse B with recorded:false, then re-answer A -> MUST return UNCERTAIN_LAUNCH (3), NOT attempt 2!
    assert.equal(cli(["dispatch", "answer", "--run", "r6-f2", "--seat", "a", "--request", `${f2b.activeDeliveryId}:q1`, "--message", "yes-a"]).status, 10);
    const f2bAns = cli(["dispatch", "answer", "--run", "r6-f2", "--seat", "a:dlv_fake_2", "--request", "q1", "--message", "yes-b"]);
    assert.equal(f2bAns.status, 10);
    assert.equal(relay(f2bAns, { ok: false, recorded: false }, ["answer", "--seat", "a:dlv_fake_2", "--request", "q1", "--message", "yes-b"]).status, 3);
    const f2aAgain = cli(["dispatch", "answer", "--run", "r6-f2", "--seat", "a", "--request", `${f2b.activeDeliveryId}:q1`, "--message", "yes-a"]);
    assert.equal(f2aAgain.status, 3);
    assert.equal(f2aAgain.json.code, "UNCERTAIN_LAUNCH");

    // F3: pre-upgrade outstanding legacy oct-reply-q1-1 journal entry blocks duplicate unkeyed reply AND accepts its original result
    const mF3 = createFakeOctopusMcp();
    const phF3 = path.join(t, "phF3.json");
    fs.writeFileSync(phF3, JSON.stringify({ runId: "r6-f3", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", target: "codex" }] }));
    const rF3 = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", phF3]), mF3);
    const f3a = rF3.json.ledger.seats.a;
    relay(cli(["dispatch", "resume", "--run", "r6-f3"]), {
      events: [{ payload: { task_id: f3a.taskId, delivery_id: f3a.activeDeliveryId, status: "needs_input", request_id: "q1", question: "q?" } }],
    });
    // Simulate a pre-upgrade 29e7205 issued entry `oct-reply-q1-1` in the run journal
    const jF3 = new R.HostOperationJournal({ stateRoot: env.RENACIMIENTO_STATE_HOME, scopeKind: "run", scopeId: "r6-f3" });
    const legReq = { kind: "mcp.call", callId: "oct-reply-q1-1", server: "octopus-collab", tool: "reply_thread", args: { thread_id: f3a.threadId, message: "yes", status: "continue" }, safety: "unkeyed", effectKey: "oct-reply-q1-1" };
    jF3.recordIssued({ callId: "oct-reply-q1-1", effectKey: "oct-reply-q1-1", safety: "unkeyed", requestPayload: legReq });
    const legRelay = jF3.openRelayStep([legReq]);
    // Re-answering without relaying must return UNCERTAIN_LAUNCH (3), NEVER emit a second reply_thread!
    const f3Dup = cli(["dispatch", "answer", "--run", "r6-f3", "--seat", "a", "--request", "q1", "--message", "yes"]);
    assert.equal(f3Dup.status, 3);
    assert.equal(f3Dup.json.code, "UNCERTAIN_LAUNCH");
    // Submitting the legacy relay result settles ANSWERED (0)!
    const f3Settle = cli(
      ["dispatch", "answer", "--seat", "a", "--request", "q1", "--message", "yes", "--op", legRelay.opId, "--results", "-"],
      JSON.stringify({ opId: legRelay.opId, stepId: legRelay.stepId, requestDigest: legRelay.requestDigest, results: { "oct-reply-q1-1": { ok: true, recorded: true, delivery_id: "leg-next" } } })
    );
    assert.equal(f3Settle.status, 0);
    assert.equal(f3Settle.json.ledger.seats.a.activeDeliveryId, "leg-next");

    // F3-hardened (Astra #1, #2, #3):
    // #1: Two threads await q1; A settles legacy oct-reply-q1-1 -> B MUST NOT replay A's receipt (positive requestSha256 check!)
    const mF3b = createFakeOctopusMcp();
    const phF3b = path.join(t, "phF3b.json");
    fs.writeFileSync(phF3b, JSON.stringify({ runId: "r6-f3-iso", phaseId: "p", operationId: "feature.worker", maxConcurrent: 2, seats: [{ seatId: "a", target: "codex" }, { seatId: "b", target: "codex" }] }));
    const rF3b = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", phF3b]), mF3b);
    const f3ba = rF3b.json.ledger.seats.a;
    const f3bb = rF3b.json.ledger.seats.b;
    relay(cli(["dispatch", "resume", "--run", "r6-f3-iso"]), {
      events: [
        { payload: { task_id: f3ba.taskId, delivery_id: f3ba.activeDeliveryId, status: "needs_input", request_id: "q1", question: "qa?" } },
        { payload: { task_id: f3bb.taskId, delivery_id: f3bb.activeDeliveryId, status: "needs_input", request_id: "q1", question: "qb?" } },
      ],
    });
    const jF3b = new R.HostOperationJournal({ stateRoot: env.RENACIMIENTO_STATE_HOME, scopeKind: "run", scopeId: "r6-f3-iso" });
    const legA = { kind: "mcp.call", callId: "oct-reply-q1-1", server: "octopus-collab", tool: "reply_thread", args: { thread_id: f3ba.threadId, message: "yes", status: "continue" }, safety: "unkeyed", effectKey: "oct-reply-q1-1" };
    jF3b.recordIssued({ callId: "oct-reply-q1-1", effectKey: "oct-reply-q1-1", safety: "unkeyed", requestPayload: legA });
    jF3b.recordReturned("oct-reply-q1-1", { ok: true, recorded: true, delivery_id: "a-next" });
    assert.equal(cli(["dispatch", "answer", "--run", "r6-f3-iso", "--seat", "a", "--request", "q1", "--message", "yes"]).status, 0);
    const bMustCall = cli(["dispatch", "answer", "--run", "r6-f3-iso", "--seat", "b", "--request", "q1", "--message", "yes"]);
    assert.equal(bMustCall.status, 10, "seat b must NOT steal seat a's legacy oct-reply-q1-1 receipt");
    assert.ok(bMustCall.json.calls[0].callId.startsWith("oct-reply-v2-"));

    // #2: Legacy attempt 2 issued under old colon key migrates cleanly (UNCERTAIN_LAUNCH -> ANSWERED)
    const mF3c = createFakeOctopusMcp();
    const phF3c = path.join(t, "phF3c.json");
    fs.writeFileSync(phF3c, JSON.stringify({ runId: "r6-f3-att2", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", target: "codex" }] }));
    const rF3c = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", phF3c]), mF3c);
    const f3ca = rF3c.json.ledger.seats.a;
    relay(cli(["dispatch", "resume", "--run", "r6-f3-att2"]), {
      events: [{ payload: { task_id: f3ca.taskId, delivery_id: f3ca.activeDeliveryId, status: "needs_input", request_id: "q1", question: "q?" } }],
    });
    const stF3c = new R.RunLedgerStore({ stateRoot: env.RENACIMIENTO_STATE_HOME, dataRoot: env.RENACIMIENTO_DATA_HOME, projectRoot: p, runId: "r6-f3-att2" });
    const lF3c = stF3c.load();
    const oldColonKey = `a:${f3ca.activeDeliveryId}:q1`;
    lF3c.answerAttempts = { [oldColonKey]: 2 };
    lF3c.lastAnswerRefused = { [oldColonKey]: 1 };
    stF3c.saveAtomic(lF3c);
    const jF3c = new R.HostOperationJournal({ stateRoot: env.RENACIMIENTO_STATE_HOME, scopeKind: "run", scopeId: "r6-f3-att2" });
    const cid2 = `oct-reply-a-${f3ca.activeDeliveryId}-q1-2`;
    const req2 = { kind: "mcp.call", callId: cid2, server: "octopus-collab", tool: "reply_thread", args: { thread_id: f3ca.threadId, message: "yes", status: "continue" }, safety: "unkeyed", effectKey: cid2 };
    jF3c.recordIssued({ callId: cid2, effectKey: cid2, safety: "unkeyed", requestPayload: req2 });
    const rel2 = jF3c.openRelayStep([req2]);
    assert.equal(cli(["dispatch", "answer", "--run", "r6-f3-att2", "--seat", "a", "--request", "q1", "--message", "yes"]).status, 3);
    const ok2 = cli(
      ["dispatch", "answer", "--seat", "a", "--request", "q1", "--message", "yes", "--op", rel2.opId, "--results", "-"],
      JSON.stringify({ opId: rel2.opId, stepId: rel2.stepId, requestDigest: rel2.requestDigest, results: { [cid2]: { ok: true, recorded: true, delivery_id: "att2-next" } } })
    );
    assert.equal(ok2.status, 0);
    assert.equal(ok2.json.ledger.seats.a.activeDeliveryId, "att2-next");

    // #3: Bare legacy oct-reply-q1 refused with recorded:false is retired on retry (emits fresh oct-reply-v2- exit 10!)
    const mF3d = createFakeOctopusMcp();
    const phF3d = path.join(t, "phF3d.json");
    fs.writeFileSync(phF3d, JSON.stringify({ runId: "r6-f3-bare", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", target: "codex" }] }));
    const rF3d = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", phF3d]), mF3d);
    const f3da = rF3d.json.ledger.seats.a;
    relay(cli(["dispatch", "resume", "--run", "r6-f3-bare"]), {
      events: [{ payload: { task_id: f3da.taskId, delivery_id: f3da.activeDeliveryId, status: "needs_input", request_id: "q1", question: "q?" } }],
    });
    const jF3d = new R.HostOperationJournal({ stateRoot: env.RENACIMIENTO_STATE_HOME, scopeKind: "run", scopeId: "r6-f3-bare" });
    const reqBare = { kind: "mcp.call", callId: "oct-reply-q1", server: "octopus-collab", tool: "reply_thread", args: { thread_id: f3da.threadId, message: "yes", status: "continue" }, safety: "unkeyed", effectKey: "oct-reply-q1" };
    jF3d.recordIssued({ callId: "oct-reply-q1", effectKey: "oct-reply-q1", safety: "unkeyed", requestPayload: reqBare });
    const relBare = jF3d.openRelayStep([reqBare]);
    const refBare = cli(
      ["dispatch", "answer", "--seat", "a", "--request", "q1", "--message", "yes", "--op", relBare.opId, "--results", "-"],
      JSON.stringify({ opId: relBare.opId, stepId: relBare.stepId, requestDigest: relBare.requestDigest, results: { "oct-reply-q1": { ok: false, recorded: false } } })
    );
    assert.equal(refBare.status, 3);
    const retryBare = cli(["dispatch", "answer", "--run", "r6-f3-bare", "--seat", "a", "--request", "q1", "--message", "yes"]);
    assert.equal(retryBare.status, 10, "bare legacy oct-reply-q1 must retire after recorded:false and issue fresh v2 call");
    assert.ok(retryBare.json.calls[0].callId.startsWith("oct-reply-v2-"));

    // R8-final (Astra #1 reverse collision, #2 c862b5f oct-reply-<24hex> upgrade, #3 edited text on issued legacy, #4 competing legacy keys):
    // #1: Reverse collision (A's bare legacy request ID equals v2-<hashB>) -> HostPort rejects digest mismatch with JOURNAL_DIVERGED (3), NEVER replays a-next!
    const mR81 = createFakeOctopusMcp();
    const phR81 = path.join(t, "phR81.json");
    fs.writeFileSync(phR81, JSON.stringify({ runId: "r8-rev", phaseId: "p", operationId: "feature.worker", maxConcurrent: 2, seats: [{ seatId: "a", target: "codex" }, { seatId: "b", target: "codex" }] }));
    const r81 = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", phR81]), mR81);
    const r81a = r81.json.ledger.seats.a;
    const r81b = r81.json.ledger.seats.b;
    const bHash = crypto.createHash("sha256").update(JSON.stringify(["b", r81b.activeDeliveryId, "q1", 1])).digest("hex").slice(0, 24);
    relay(cli(["dispatch", "resume", "--run", "r8-rev"]), {
      events: [
        { payload: { task_id: r81a.taskId, delivery_id: r81a.activeDeliveryId, status: "needs_input", request_id: `v2-${bHash}`, question: "qa?" } },
        { payload: { task_id: r81b.taskId, delivery_id: r81b.activeDeliveryId, status: "needs_input", request_id: "q1", question: "qb?" } },
      ],
    });
    const j81 = new R.HostOperationJournal({ stateRoot: env.RENACIMIENTO_STATE_HOME, scopeKind: "run", scopeId: "r8-rev" });
    const collideCid = `oct-reply-v2-${bHash}`;
    const legRevReq = { kind: "mcp.call", callId: collideCid, server: "octopus-collab", tool: "reply_thread", args: { thread_id: r81a.threadId, message: "yes", status: "continue" }, safety: "unkeyed", effectKey: collideCid };
    j81.recordIssued({ callId: collideCid, effectKey: collideCid, safety: "unkeyed", requestPayload: legRevReq });
    j81.recordReturned(collideCid, { ok: true, recorded: true, delivery_id: "a-next" });
    const bRevRes = cli(["dispatch", "answer", "--run", "r8-rev", "--seat", "b", "--request", "q1", "--message", "yes"]);
    assert.equal(bRevRes.status, 3, "reverse callId collision must fail closed JOURNAL_DIVERGED, NEVER replay seat a's a-next");
    assert.equal(bRevRes.json.code, "JOURNAL_DIVERGED");

    // #2: Upgrade from c862b5f (issued oct-reply-<24hex>) -> re-answer returns UNCERTAIN_LAUNCH (3) -> relay settles ANSWERED (0)
    const mR82 = createFakeOctopusMcp();
    const phR82 = path.join(t, "phR82.json");
    fs.writeFileSync(phR82, JSON.stringify({ runId: "r8-c862", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", target: "codex" }] }));
    const r82 = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", phR82]), mR82);
    const r82a = r82.json.ledger.seats.a;
    relay(cli(["dispatch", "resume", "--run", "r8-c862"]), {
      events: [{ payload: { task_id: r82a.taskId, delivery_id: r82a.activeDeliveryId, status: "needs_input", request_id: "q1", question: "q?" } }],
    });
    const j82 = new R.HostOperationJournal({ stateRoot: env.RENACIMIENTO_STATE_HOME, scopeKind: "run", scopeId: "r8-c862" });
    const v1Cid = `oct-reply-${crypto.createHash("sha256").update(JSON.stringify(["a", r82a.activeDeliveryId, "q1", 1])).digest("hex").slice(0, 24)}`;
    const v1Req = { kind: "mcp.call", callId: v1Cid, server: "octopus-collab", tool: "reply_thread", args: { thread_id: r82a.threadId, message: "yes", status: "continue" }, safety: "unkeyed", effectKey: v1Cid };
    j82.recordIssued({ callId: v1Cid, effectKey: v1Cid, safety: "unkeyed", requestPayload: v1Req });
    const v1Rel = j82.openRelayStep([v1Req]);
    assert.equal(cli(["dispatch", "answer", "--run", "r8-c862", "--seat", "a", "--request", "q1", "--message", "yes"]).status, 3);
    // #3: Retrying with edited message "no" ALSO stays UNCERTAIN_LAUNCH (3) and does NOT invalidate first relay!
    assert.equal(cli(["dispatch", "answer", "--run", "r8-c862", "--seat", "a", "--request", "q1", "--message", "no"]).status, 3);
    const v1Ok = cli(
      ["dispatch", "answer", "--seat", "a", "--request", "q1", "--message", "yes", "--op", v1Rel.opId, "--results", "-"],
      JSON.stringify({ opId: v1Rel.opId, stepId: v1Rel.stepId, requestDigest: v1Rel.requestDigest, results: { [v1Cid]: { ok: true, recorded: true, delivery_id: "v1-next" } } })
    );
    assert.equal(v1Ok.status, 0);
    assert.equal(v1Ok.json.ledger.seats.a.activeDeliveryId, "v1-next");

    // #4: Competing legacy keys (a:dlv:q1=1 AND a:q1=2 with oct-reply-q1-2 issued) -> UNCERTAIN_LAUNCH (3) then ANSWERED (0)!
    const mR84 = createFakeOctopusMcp();
    const phR84 = path.join(t, "phR84.json");
    fs.writeFileSync(phR84, JSON.stringify({ runId: "r8-comp", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", target: "codex" }] }));
    const r84 = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", phR84]), mR84);
    const r84a = r84.json.ledger.seats.a;
    relay(cli(["dispatch", "resume", "--run", "r8-comp"]), {
      events: [{ payload: { task_id: r84a.taskId, delivery_id: r84a.activeDeliveryId, status: "needs_input", request_id: "q1", question: "q?" } }],
    });
    const st84 = new R.RunLedgerStore({ stateRoot: env.RENACIMIENTO_STATE_HOME, dataRoot: env.RENACIMIENTO_DATA_HOME, projectRoot: p, runId: "r8-comp" });
    const l84 = st84.load();
    l84.answerAttempts = { [`a:${r84a.activeDeliveryId}:q1`]: 1, ["a:q1"]: 2 };
    st84.saveAtomic(l84);
    const j84 = new R.HostOperationJournal({ stateRoot: env.RENACIMIENTO_STATE_HOME, scopeKind: "run", scopeId: "r8-comp" });
    const q12Req = { kind: "mcp.call", callId: "oct-reply-q1-2", server: "octopus-collab", tool: "reply_thread", args: { thread_id: r84a.threadId, message: "yes", status: "continue" }, safety: "unkeyed", effectKey: "oct-reply-q1-2" };
    j84.recordIssued({ callId: "oct-reply-q1-2", effectKey: "oct-reply-q1-2", safety: "unkeyed", requestPayload: q12Req });
    const q12Rel = j84.openRelayStep([q12Req]);
    assert.equal(cli(["dispatch", "answer", "--run", "r8-comp", "--seat", "a", "--request", "q1", "--message", "yes"]).status, 3);
    const q12Ok = cli(
      ["dispatch", "answer", "--seat", "a", "--request", "q1", "--message", "yes", "--op", q12Rel.opId, "--results", "-"],
      JSON.stringify({ opId: q12Rel.opId, stepId: q12Rel.stepId, requestDigest: q12Rel.requestDigest, results: { "oct-reply-q1-2": { ok: true, recorded: true, delivery_id: "q12-next" } } })
    );
    assert.equal(q12Ok.status, 0);
    assert.equal(q12Ok.json.ledger.seats.a.activeDeliveryId, "q12-next");

    // R9-final: missing requestSha256 -> JOURNAL_DIVERGED; pre-upgrade seal without lastGroupEffectKey recovers from pendingEffects;
    // returned legacy #2 recovered on crash-before-ledger-save; attempt 11 v1 hash & bare v2-special blocked UNCERTAIN_LAUNCH; competing #2 refusal advances directly to #3!
    // 1) Missing requestSha256 on cached entry -> JOURNAL_DIVERGED
    const j81Doc = j81.load();
    delete j81Doc.entries[collideCid].requestSha256;
    fs.writeFileSync(j81.journalPath, JSON.stringify(j81Doc, null, 2));
    const missingShaRes = cli(["dispatch", "answer", "--run", "r8-rev", "--seat", "b", "--request", "q1", "--message", "yes"]);
    assert.equal(missingShaRes.status, 3);
    assert.equal(missingShaRes.json.code, "JOURNAL_DIVERGED");

    // 2) Pre-upgrade seal continuation without lastGroupEffectKey recovers effectKey from ledger.pendingEffects!
    const m9s = createFakeOctopusMcp();
    const ph9s = path.join(t, "ph9s.json");
    fs.writeFileSync(ph9s, JSON.stringify({ runId: "r9-seal-upg", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", target: "codex" }] }));
    let s9 = cli(["dispatch", "start", "--adapter", "octopus", "--phase", ph9s]);
    while (s9.status === 10 && s9.json.calls[0].tool !== "batch_seal") {
      const c = s9.json.calls[0];
      s9 = relay(s9, c.kind === "mcp.listTools" ? await m9s.listTools() : await m9s.call(c));
    }
    const st9s = new R.RunLedgerStore({ stateRoot: env.RENACIMIENTO_STATE_HOME, dataRoot: env.RENACIMIENTO_DATA_HOME, projectRoot: p, runId: "r9-seal-upg" });
    const l9s = st9s.load();
    delete l9s.lastGroupEffectKey; // simulate pre-f56e1bd ledger
    st9s.saveAtomic(l9s);
    const s9Done = relay(s9, await m9s.call(s9.json.calls[0]));
    assert.equal(s9Done.status, 11, "pre-upgrade seal must recover effectKey from pendingEffects");
    assert.equal(s9Done.json.ledger.sealed, true);

    // 3) Returned legacy #2 recovered on crash-before-ledger-save (ANSWERED/0, no duplicate exit 10!)
    const m9r = createFakeOctopusMcp();
    const ph9r = path.join(t, "ph9r.json");
    fs.writeFileSync(ph9r, JSON.stringify({ runId: "r9-ret2", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", target: "codex" }] }));
    const r9r = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", ph9r]), m9r);
    const r9ra = r9r.json.ledger.seats.a;
    relay(cli(["dispatch", "resume", "--run", "r9-ret2"]), {
      events: [{ payload: { task_id: r9ra.taskId, delivery_id: r9ra.activeDeliveryId, status: "needs_input", request_id: "q1", question: "q?" } }],
    });
    const st9r = new R.RunLedgerStore({ stateRoot: env.RENACIMIENTO_STATE_HOME, dataRoot: env.RENACIMIENTO_DATA_HOME, projectRoot: p, runId: "r9-ret2" });
    const l9r = st9r.load();
    l9r.answerAttempts = { [`a:${r9ra.activeDeliveryId}:q1`]: 2 };
    l9r.lastAnswerRefused = { [`a:${r9ra.activeDeliveryId}:q1`]: 1 };
    st9r.saveAtomic(l9r);
    const j9r = new R.HostOperationJournal({ stateRoot: env.RENACIMIENTO_STATE_HOME, scopeKind: "run", scopeId: "r9-ret2" });
    const cid9r = `oct-reply-a-${r9ra.activeDeliveryId}-q1-2`;
    const req9r = { kind: "mcp.call", callId: cid9r, server: "octopus-collab", tool: "reply_thread", args: { thread_id: r9ra.threadId, message: "yes", status: "continue" }, safety: "unkeyed", effectKey: cid9r };
    j9r.recordIssued({ callId: cid9r, effectKey: cid9r, safety: "unkeyed", requestPayload: req9r });
    j9r.recordReturned(cid9r, { ok: true, recorded: true, delivery_id: "ret2-next" });
    const rec9r = cli(["dispatch", "answer", "--run", "r9-ret2", "--seat", "a", "--request", "q1", "--message", "yes"]);
    assert.equal(rec9r.status, 0);
    assert.equal(rec9r.json.ledger.seats.a.activeDeliveryId, "ret2-next");

    // 4) Attempt 11 v1 hash & bare oct-reply-v2-special both stay UNCERTAIN_LAUNCH (3) even with edited text!
    const m911 = createFakeOctopusMcp();
    const ph911 = path.join(t, "ph911.json");
    fs.writeFileSync(ph911, JSON.stringify({ runId: "r9-att11", phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", target: "codex" }] }));
    const r911 = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", ph911]), m911);
    const r911a = r911.json.ledger.seats.a;
    relay(cli(["dispatch", "resume", "--run", "r9-att11"]), {
      events: [{ payload: { task_id: r911a.taskId, delivery_id: r911a.activeDeliveryId, status: "needs_input", request_id: "v2-special", question: "q?" } }],
    });
    const st911 = new R.RunLedgerStore({ stateRoot: env.RENACIMIENTO_STATE_HOME, dataRoot: env.RENACIMIENTO_DATA_HOME, projectRoot: p, runId: "r9-att11" });
    const l911 = st911.load();
    l911.answerAttempts = { [JSON.stringify(["a", r911a.activeDeliveryId, "v2-special"])]: 11 };
    st911.saveAtomic(l911);
    const j911 = new R.HostOperationJournal({ stateRoot: env.RENACIMIENTO_STATE_HOME, scopeKind: "run", scopeId: "r9-att11" });
    const cid11 = `oct-reply-${crypto.createHash("sha256").update(JSON.stringify(["a", r911a.activeDeliveryId, "v2-special", 11])).digest("hex").slice(0, 24)}`;
    const req11 = { kind: "mcp.call", callId: cid11, server: "octopus-collab", tool: "reply_thread", args: { thread_id: r911a.threadId, message: "yes", status: "continue" }, safety: "unkeyed", effectKey: cid11 };
    j911.recordIssued({ callId: cid11, effectKey: cid11, safety: "unkeyed", requestPayload: req11 });
    assert.equal(cli(["dispatch", "answer", "--run", "r9-att11", "--seat", "a", "--request", "v2-special", "--message", "no"]).status, 3);

    // 5) Bare legacy request ID with numeric suffix (`q-9007199254740992` and `q-42`) records attempt 1, then advances cleanly #2 -> #3 across two refusals!
    for (const reqId of ["q-9007199254740992", "q-42"]) {
      const rid = `r10-bare-${reqId}`;
      const m10 = createFakeOctopusMcp();
      const ph10 = path.join(t, `ph-${rid}.json`);
      fs.writeFileSync(ph10, JSON.stringify({ runId: rid, phaseId: "p", operationId: "feature.worker", seats: [{ seatId: "a", target: "codex" }] }));
      const r10 = await drive(cli(["dispatch", "start", "--adapter", "octopus", "--phase", ph10]), m10);
      const r10a = r10.json.ledger.seats.a;
      relay(cli(["dispatch", "resume", "--run", rid]), {
        events: [{ payload: { task_id: r10a.taskId, delivery_id: r10a.activeDeliveryId, status: "needs_input", request_id: reqId, question: "q?" } }],
      });
      const j10 = new R.HostOperationJournal({ stateRoot: env.RENACIMIENTO_STATE_HOME, scopeKind: "run", scopeId: rid });
      const bareCid = `oct-reply-${reqId}`;
      const bareReq = { kind: "mcp.call", callId: bareCid, server: "octopus-collab", tool: "reply_thread", args: { thread_id: r10a.threadId, message: "yes", status: "continue" }, safety: "unkeyed", effectKey: bareCid };
      j10.recordIssued({ callId: bareCid, effectKey: bareCid, safety: "unkeyed", requestPayload: bareReq });
      const bareRel = j10.openRelayStep([bareReq]);
      // Refusal #1 on bare legacy entry -> records attempt 1
      assert.equal(
        cli(
          ["dispatch", "answer", "--seat", "a", "--request", reqId, "--message", "yes", "--op", bareRel.opId, "--results", "-"],
          JSON.stringify({ opId: bareRel.opId, stepId: bareRel.stepId, requestDigest: bareRel.requestDigest, results: { [bareCid]: { ok: false, recorded: false } } })
        ).status,
        3
      );
      // Retry #2 -> emits fresh v2 call (exit 10), then refuse #2
      const att2 = cli(["dispatch", "answer", "--run", rid, "--seat", "a", "--request", reqId, "--message", "yes"]);
      assert.equal(att2.status, 10);
      assert.equal(relay(att2, { ok: false, recorded: false }, ["answer", "--seat", "a", "--request", reqId, "--message", "yes"]).status, 3);
      // Retry #3 -> MUST emit fresh v2 call #3 (exit 10), NEVER loop on unsafe integer!
      const att3 = cli(["dispatch", "answer", "--run", rid, "--seat", "a", "--request", reqId, "--message", "yes"]);
      assert.equal(att3.status, 10);
      assert.notEqual(att3.json.calls[0].callId, att2.json.calls[0].callId);
    }
  } finally {
    fs.rmSync(t, { recursive: true, force: true });
  }
});
