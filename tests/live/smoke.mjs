#!/usr/bin/env node
/**
 * Opt-in Level 0 live ADE smoke suite.
 * Runs ONLY when RENACIMIENTO_LIVE=<adapterId> is explicitly set; otherwise exits 0 without touching any host.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

import { HostOperationJournal, createJournaledHostPort, loadAdapter } from "../../runtime/index.mjs";
import { resolveStateRoot } from "../../runtime/ledger-store.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const target = process.env.RENACIMIENTO_LIVE;

if (!target) {
  console.log("SKIP: set RENACIMIENTO_LIVE=<octopus|se|orca|paseo|t3-code> to run opt-in live Level 0 probe.");
  process.exit(0);
}

const adapter = await loadAdapter(REPO_ROOT, target);
const journal = new HostOperationJournal({
  stateRoot: resolveStateRoot(process.env),
  scopeKind: "op",
  scopeId: `live-smoke-${target}-${Date.now()}`,
});
journal.init({ adapterId: target, route: "live_probe", command: "live.smoke" });
const hostPort = createJournaledHostPort({
  journal,
  projectRoot: REPO_ROOT,
  hostProcessEnv: adapter.manifest.hostProcessEnv ?? [],
});

try {
  const probe = await adapter.driver.probeRuntime({ workspaceRoot: REPO_ROOT, hostPort });
  console.log(JSON.stringify({ status: "PROBED", adapterId: target, probe }, null, 2));
} catch (err) {
  if (err.code === "HOST_CALL_PENDING") {
    console.log(JSON.stringify(err.relay, null, 2));
    process.exit(10);
  }
  console.error(JSON.stringify({ status: "BLOCKED", adapterId: target, code: err.code ?? "HOST_UNAVAILABLE", reason: err.message }, null, 2));
  process.exit(3);
}
