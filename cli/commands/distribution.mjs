import { spawnSync } from "node:child_process";
import path from "node:path";

import {
  doctorDistribution,
  installDistribution,
  packDistribution,
  uninstallDistribution,
} from "../../distribution/runner.mjs";
import { resolveDataRoot } from "../../runtime/ledger-store.mjs";
import { resolveActiveAde } from "../../runtime/ade-resolver.mjs";
import { loadAdapter } from "../../runtime/discovery.mjs";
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

export function runUninstallCommand({ flags }) {
  return uninstallDistribution({
    targetDir: flags.target,
    dataRoot: resolveDataRoot(process.env),
    adapterId: flags.adapter ?? null,
    prefix: flags.prefix ?? (flags.adapter ? `${flags.adapter}-` : "rn-"),
    profile: flags.profile ?? null,
    dryRun: Boolean(flags["dry-run"]),
  });
}

export async function runDoctorCommand({ repoRoot, flags, stdinText }) {
  const result = { ok: true, cliExit: 0, checks: {} };

  if (flags.target) {
    const instDoc = doctorDistribution({
      targetDir: flags.target,
      dataRoot: resolveDataRoot(process.env),
      adapterId: flags.adapter ?? null,
      prefix: flags.prefix ?? (flags.adapter ? `${flags.adapter}-` : "rn-"),
      profile: flags.profile ?? null,
    });
    result.checks.installation = instDoc;
    if (!instDoc.ok) {
      result.ok = false;
      result.cliExit = 1;
    }
  }

  if (flags.host) {
    const parsed = parseMcpInventoryFlag({
      mcpInventoryArg: flags["mcp-inventory"] ?? null,
      mcpInventoryFile: flags["mcp-inventory-file"] ?? null,
      mcpNone: Boolean(flags["mcp-none"]),
      stdinText,
    });
    if (!parsed.ok) return parsed;
    const resolved = resolveActiveAde({
      repoRoot,
      explicitAdapter: flags.adapter ?? null,
      explicitRoute: flags.route ?? null,
      env: process.env,
      mcpInventory: parsed.mcpInventory,
      projectRoot: flags.project ?? process.cwd(),
    });
    if (resolved.status !== "RESOLVED") return resolved;

    const adapter = await loadAdapter(repoRoot, resolved.adapterId);
    const probe = await adapter.driver.probeRuntime({
      workspaceRoot: flags.project ?? process.cwd(),
      route: resolved.route,
    });
    result.checks.host = { adapterId: resolved.adapterId, route: resolved.route, probe };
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
