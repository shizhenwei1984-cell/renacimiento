import fs from "node:fs";

import {
  answerDispatchRequest,
  cancelDispatchRun,
  inspectDispatchStatus,
  resumeDispatchWithPinCheck,
  startDispatchPhase,
} from "../../runtime/orchestrator.mjs";
import { parseMcpInventoryFlag } from "./resolve-ade.mjs";

export async function runDispatchCommand({ repoRoot, subcommand, flags, stdinText }) {
  const projectRoot = flags.project ?? process.cwd();

  if (subcommand === "status") {
    if (!flags.run) {
      return { status: "ERROR", code: "INVALID_NAME_COMPONENT", cliExit: 2, reason: "dispatch status requires --run <id>" };
    }
    return inspectDispatchStatus({ projectRoot, runId: flags.run });
  }

  if (subcommand === "cancel") {
    const runId = flags.run ?? flags.op;
    if (!runId) {
      return { status: "ERROR", cliExit: 2, reason: "dispatch cancel requires --run <id>" };
    }
    return cancelDispatchRun({ repoRoot, projectRoot, runId });
  }

  if (subcommand === "answer") {
    const runId = flags.run ?? flags.op;
    if (!runId || !flags.seat || !flags.request) {
      return { status: "ERROR", cliExit: 2, reason: "dispatch answer requires --run <id> --seat <seatId> --request <nativeRequestId>" };
    }
    return answerDispatchRequest({
      repoRoot,
      projectRoot,
      runId,
      seatId: flags.seat,
      nativeRequestId: flags.request,
      message: flags.message ?? "",
      action: flags.action ?? "reply",
      responder: flags.responder ?? "coordinator",
    });
  }

  if (subcommand === "resume") {
    const runId = flags.run ?? flags.op;
    if (!runId) {
      return { status: "ERROR", cliExit: 2, reason: "dispatch resume requires --run <id> or --op <id>" };
    }
    const relayResults = flags.results === "-" ? stdinText : flags.results ? fs.readFileSync(flags.results, "utf8") : null;
    const wakePayload = flags.wake === "-" ? stdinText : flags.wake ? fs.readFileSync(flags.wake, "utf8") : null;
    return resumeDispatchWithPinCheck({
      repoRoot,
      projectRoot,
      runId,
      explicitAdapter: flags.adapter ?? null,
      explicitRoute: flags.route ?? null,
      relayResults,
      wakePayload,
    });
  }

  if (subcommand === "start") {
    if (!flags.phase) {
      return { status: "ERROR", cliExit: 2, reason: "dispatch start requires --phase <file>" };
    }
    const phaseSpec = JSON.parse(fs.readFileSync(flags.phase, "utf8"));
    const inv = parseMcpInventoryFlag({
      mcpInventoryArg: flags["mcp-inventory"] ?? null,
      mcpInventoryFile: flags["mcp-inventory-file"] ?? null,
      mcpNone: Boolean(flags["mcp-none"]),
      stdinText,
    });
    if (!inv.ok) return inv;

    return startDispatchPhase({
      repoRoot,
      projectRoot,
      explicitAdapter: flags.adapter ?? null,
      explicitRoute: flags.route ?? null,
      env: process.env,
      mcpInventory: inv.mcpInventory,
      phaseSpec,
    });
  }

  return { status: "ERROR", cliExit: 2, reason: `Unknown dispatch subcommand "${subcommand}"` };
}
