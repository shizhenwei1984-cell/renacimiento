import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  doctorDistribution,
  installDistribution,
  packDistribution,
  resolveEffectivePrefix,
  uninstallDistribution,
} from "../../distribution/runner.mjs";
import { resolveActiveAde } from "../../runtime/ade-resolver.mjs";
import { loadAdapter } from "../../runtime/discovery.mjs";
import { composeEvidence, measureDurableStore, measureReadOnlyAuditGuard } from "../../runtime/evidence.mjs";
import { evaluateOperationGate, loadOperationsContract } from "../../runtime/gate.mjs";
import { HostOperationJournal } from "../../runtime/host-op.mjs";
import { HostCallPendingError, createJournaledHostPort } from "../../runtime/host-port.mjs";
import { resolveDataRoot, resolveStateRoot } from "../../runtime/ledger-store.mjs";
import { parseMcpInventoryFlag } from "./resolve-ade.mjs";

export async function runInstallCommand({ repoRoot, flags }) {
  const attach = flags.attach ? String(flags.attach).split(",").map((s) => s.trim()).filter(Boolean) : [];
  return installDistribution({
    repoRoot,
    adapterId: flags.adapter ?? null,
    targetDir: flags.target ?? null,
    projectRoot: flags.project ?? process.cwd(),
    scope: flags.scope ?? "user",
    selfContained: Boolean(flags["self-contained"]),
    prefix: flags.prefix,
    profile: flags.profile ?? null,
    dataRoot: resolveDataRoot(process.env),
    attach,
    dryRun: Boolean(flags["dry-run"]),
  });
}

export function runUninstallCommand({ repoRoot, flags }) {
  const detach = flags.detach ? String(flags.detach).split(",").map((s) => s.trim()).filter(Boolean) : [];
  return uninstallDistribution({
    repoRoot,
    targetDir: flags.target ?? null,
    projectRoot: flags.project ?? process.cwd(),
    scope: flags.scope ?? "user",
    dataRoot: resolveDataRoot(process.env),
    adapterId: flags.adapter ?? null,
    prefix: flags.prefix !== undefined ? flags.prefix : resolveEffectivePrefix(repoRoot, { adapterId: flags.adapter ?? null }),
    profile: flags.profile ?? null,
    detach,
    dryRun: Boolean(flags["dry-run"]),
  });
}

export async function runDoctorCommand({ repoRoot, flags, stdinText }) {
  const result = { ok: true, cliExit: 0, checks: {} };
  const projectRoot = flags.project ?? process.cwd();

  if (flags.target) {
    const instDoc = doctorDistribution({
      repoRoot,
      targetDir: flags.target,
      dataRoot: resolveDataRoot(process.env),
      adapterId: flags.adapter ?? null,
      prefix: flags.prefix !== undefined ? flags.prefix : resolveEffectivePrefix(repoRoot, { adapterId: flags.adapter ?? null }),
      profile: flags.profile ?? null,
    });
    result.checks.installation = instDoc;
    if (!instDoc.ok) {
      result.ok = false;
      result.cliExit = 1;
    }
  }

  if (flags.host) {
    const stateRoot = resolveStateRoot(process.env);
    let adapterId = flags.adapter ?? null;
    let route = flags.route ?? null;
    const opId = flags.op ?? `doctor-${crypto.randomBytes(6).toString("hex")}`;
    let journal;
    try {
      journal = new HostOperationJournal({ stateRoot, scopeKind: "op", scopeId: opId });
    } catch (err) {
      return {
        ok: false,
        status: "REFUSED",
        code: err.code ?? "INVALID_NAME_COMPONENT",
        cliExit: 4,
        reason: err.message,
      };
    }

    // If continuing an existing doctor --op, recover pinned adapterId & route from journal (C18)
    const existingJournal = flags.op ? journal.load() : null;
    if (existingJournal) {
      adapterId = existingJournal.adapterId;
      route = existingJournal.route;
    } else {
      const parsed = parseMcpInventoryFlag({
        mcpInventoryArg: flags["mcp-inventory"] ?? null,
        mcpInventoryFile: flags["mcp-inventory-file"] ?? null,
        mcpNone: Boolean(flags["mcp-none"]),
        stdinText,
      });
      if (!parsed.ok) return parsed;
      const resolved = resolveActiveAde({
        repoRoot,
        explicitAdapter: adapterId,
        explicitRoute: route,
        env: process.env,
        mcpInventory: parsed.mcpInventory,
        projectRoot,
      });
      if (resolved.status !== "RESOLVED") return resolved;
      adapterId = resolved.adapterId;
      route = resolved.route;
      journal.init({ adapterId, route, command: "doctor.host" });
    }

    if (flags.results) {
      const rawResults = flags.results === "-" ? stdinText : fs.readFileSync(flags.results, "utf8");
      const ing = journal.ingestRelayResults(rawResults);
      if (!ing.ok) return { ok: false, status: "BLOCKED", ...ing };
    }

    let adapter;
    try {
      adapter = await loadAdapter(repoRoot, adapterId);
    } catch (err) {
      return { ok: false, status: "REFUSED", code: err.code ?? "ADAPTER_NOT_FOUND", cliExit: err.code === "USER_EDITED_TARGET" ? 4 : 3, reason: err.message };
    }

    const hostPort = createJournaledHostPort({
      journal,
      projectRoot,
      hostProcessEnv: adapter.manifest.hostProcessEnv ?? [],
    });

    let probe;
    try {
      probe = await adapter.driver.probeRuntime({ workspaceRoot: projectRoot, route, hostPort });
    } catch (err) {
      if (err instanceof HostCallPendingError) {
        return err.relay;
      }
      return {
        ok: false,
        status: "BLOCKED",
        code: err.code ?? "HOST_UNAVAILABLE",
        cliExit: 3,
        reason: err.message,
      };
    }

    // Compute honest per-route operation coverage table (C18)
    const coreEv = {
      ...measureDurableStore(stateRoot),
      ...measureReadOnlyAuditGuard(repoRoot),
    };
    const evidence = composeEvidence({ core: coreEv, host: probe });
    const contract = loadOperationsContract(repoRoot);
    const operations = {};
    let allowedCount = 0;
    for (const opIdKey of Object.keys(contract.operations)) {
      const g = evaluateOperationGate(contract, opIdKey, evidence);
      operations[opIdKey] = { allowed: g.allowed, status: g.status, code: g.code, reasons: g.reasons };
      if (g.allowed) allowedCount += 1;
    }

    result.checks.host = {
      adapterId,
      route,
      probe,
      operationsCoverage: {
        allowed: allowedCount,
        total: Object.keys(contract.operations).length,
        operations,
      },
    };
    if (probe.sessionOwnershipProven !== true) {
      result.ok = false;
      result.code = "HOST_SESSION_UNOWNED";
      result.cliExit = 3;
    }
  }

  return result;
}

export function runVerifyCommand({ repoRoot }) {
  const res = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "verify-adapters.mjs")], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return {
    ok: res.status === 0,
    status: res.status === 0 ? "PASS" : "FAIL",
    cliExit: res.status ?? 1,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}

export function runPackCommand({ repoRoot, flags }) {
  if (!flags.out) {
    return { status: "ERROR", cliExit: 2, reason: "pack requires --out <absent_dir>" };
  }
  return packDistribution({
    repoRoot,
    adapterId: flags.adapter ?? null,
    outDir: flags.out,
  });
}
