#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runDispatchCommand } from "../cli/commands/dispatch.mjs";
import {
  runDoctorCommand,
  runInstallCommand,
  runPackCommand,
  runUninstallCommand,
  runVerifyCommand,
} from "../cli/commands/distribution.mjs";
import { runResolveAdeCommand } from "../cli/commands/resolve-ade.mjs";
import { runSetupCommand } from "../cli/commands/setup.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const BOOLEAN_FLAGS = new Set([
  "json",
  "dry-run",
  "host",
  "mcp-none",
  "self-contained",
]);

function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
      } else {
        flags[key] = argv[++i];
      }
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

function readStdinIfNeeded(flags) {
  if (flags["mcp-inventory"] === "-" || flags.results === "-" || flags.wake === "-") {
    return fs.readFileSync(0, "utf8");
  }
  return null;
}

async function main() {
  const { positionals, flags } = parseCliArgs(process.argv.slice(2));
  const command = positionals[0];
  const subcommand = positionals[1] ?? null;
  const stdinText = readStdinIfNeeded(flags);

  let res;
  if (command === "resolve-ade") {
    res = runResolveAdeCommand({ repoRoot: REPO_ROOT, flags, stdinText });
  } else if (command === "dispatch") {
    res = await runDispatchCommand({ repoRoot: REPO_ROOT, subcommand, flags, stdinText });
  } else if (command === "install") {
    res = await runInstallCommand({ repoRoot: REPO_ROOT, flags });
  } else if (command === "uninstall") {
    res = runUninstallCommand({ repoRoot: REPO_ROOT, flags });
  } else if (command === "doctor") {
    res = await runDoctorCommand({ repoRoot: REPO_ROOT, flags, stdinText });
  } else if (command === "verify") {
    res = runVerifyCommand({ repoRoot: REPO_ROOT });
  } else if (command === "pack") {
    res = runPackCommand({ repoRoot: REPO_ROOT, flags });
  } else if (command === "setup") {
    res = await runSetupCommand({ repoRoot: REPO_ROOT, subcommand, flags, stdinText });
  } else {
    res = {
      status: "ERROR",
      cliExit: 2,
      reason: `Unknown command "${command ?? ""}". Available: resolve-ade, install, uninstall, doctor, setup, verify, pack, dispatch`,
    };
  }

  if (flags.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  } else {
    const summary = res.reason ?? `${res.status ?? (res.ok ? "OK" : "FAIL")}${res.adapterId ? ` (${res.adapterId})` : ""}`;
    process.stdout.write(`${summary}\n`);
  }
  process.exit(res.cliExit ?? (res.ok ? 0 : 1));
}

main().catch((err) => {
  process.stderr.write(`${err.stack || err.message}\n`);
  process.exit(1);
});
