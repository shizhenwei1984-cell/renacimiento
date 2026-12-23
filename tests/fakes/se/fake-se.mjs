#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HELP_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../fixtures/hosts/se/v1/help.txt"
);

const args = process.argv.slice(2);
const fault = process.env.FAKE_FAULT || "";

if (args[0] === "--version") {
  process.stdout.write("super.engineering-cli 0.9.0-fake api=46\n");
  process.exit(0);
}

if (args[0] === "status" && args.includes("--json")) {
  process.stdout.write(
    JSON.stringify({
      ok: true,
      api_version: 46,
      app_version: "0.1.0-fake",
      instance: { pid: process.pid, build_channel: "fake" },
    }) + "\n"
  );
  process.exit(0);
}

if (args[0] === "layout" && args[1] === "capabilities") {
  process.stdout.write(
    JSON.stringify({
      kind: "layout_capabilities",
      response: { kind: "layout_capabilities", team_runs: true, team_runs_read: true },
    }) + "\n"
  );
  process.exit(0);
}

if (args[0] === "chat" && args[1] === "providers") {
  process.stdout.write(
    JSON.stringify({
      providers: [
        {
          provider_key: "codex",
          display_name: "Codex",
          enabled: true,
          vendor: "openai",
          models: [
            { id: "m1", label: "M1", supported_reasoning_efforts: ["low", "medium", "high"] },
            { id: "m2", label: "M2", supported_reasoning_efforts: ["medium", "high"] },
          ],
          supported_reasoning_efforts: ["low", "medium", "high"],
        },
        {
          provider_key: "devin",
          display_name: "Devin",
          enabled: true,
          vendor: "cognition",
          models: [{ id: "m2", label: "M2", supported_reasoning_efforts: ["medium", "high"] }],
          supported_reasoning_efforts: ["medium", "high"],
        },
        {
          provider_key: "disabled_provider",
          display_name: "Disabled",
          enabled: false,
          models: [],
          supported_reasoning_efforts: [],
        },
      ],
    }) + "\n"
  );
  process.exit(0);
}

if (args[0] === "team" && args[1] === "run" && args.includes("--help")) {
  process.stdout.write(fs.readFileSync(HELP_PATH, "utf8"));
  process.exit(0);
}

if (args[0] === "team" && args[1] === "list") {
  if (!args.includes("--worktree")) {
    process.stdout.write(
      JSON.stringify({ kind: "cli_error", error: { code: "worktree_required", message: "pass --worktree PATH" } }) + "\n"
    );
    process.exit(3);
  }
  const runs =
    fault === "found-key"
      ? [{ id: "run-found-1", idempotency_key: process.env.FAKE_FOUND_KEY || "eff-found", state: "Running", roles: [] }]
      : [];
  process.stdout.write(JSON.stringify({ kind: "team_runs", response: { runs } }) + "\n");
  process.exit(0);
}

if (args[0] === "team" && args[1] === "status") {
  const runIdx = args.indexOf("--run");
  const runId = runIdx >= 0 ? args[runIdx + 1] : "team-1";
  process.stdout.write(
    JSON.stringify({
      kind: "team_run",
      response: {
        run: {
          id: runId,
          state: fault === "status-cancelled" ? "Cancelled" : "Running",
          roles: [
            {
              label: "s1",
              stable_target_id: "chat:codex-1",
              state: fault === "status-done" ? "Done" : "Working",
              report: fault === "status-done" ? { summary: "ok" } : null,
            },
          ],
        },
      },
    }) + "\n"
  );
  process.exit(0);
}

if (args[0] === "agent" && args[1] === "stop") {
  const toIdx = args.indexOf("--to");
  const toVal = toIdx >= 0 ? args[toIdx + 1] : "id:unknown";
  const tid = toVal.replace(/^id:/, "");
  process.stdout.write(
    JSON.stringify({
      kind: "agent_stop",
      response: {
        targets: [{ ok: fault !== "stop-fail", target: { kind: "id", stable_target_id: tid } }],
      },
    }) + "\n"
  );
  process.exit(0);
}

if (args[0] === "team" && args[1] === "run") {
  const labels = [];
  const prompts = [];
  let key = null;
  let worktree = null;
  for (let i = 2; i < args.length; i += 1) {
    if (args[i] === "--prompt-file" || args[i] === "--result-file") {
      process.stderr.write(`error: unsupported flag on se team run: ${args[i]}\n`);
      process.exit(2);
    }
    if (args[i] === "--label") labels.push(args[++i]);
    else if (args[i] === "--prompt") prompts.push(args[++i]);
    else if (args[i] === "--idempotency-key") key = args[++i];
    else if (args[i] === "--worktree") worktree = args[++i];
  }
  if (labels.length === 0 || prompts.length !== labels.length) {
    process.stderr.write("error: se team run requires one --prompt TEXT per --label\n");
    process.exit(2);
  }
  const roles = labels
    .filter((_, idx) => !(fault === "missing-role" && idx === labels.length - 1))
    .map((label, idx) => ({
      label,
      provider_key: "codex",
      model: "m1",
      reasoning_effort: "high",
      stable_target_id: `chat:codex-fake-${idx + 1}`,
      state: "Working",
      report: null,
    }));
  process.stdout.write(
    JSON.stringify({
      kind: "team_run",
      response: {
        run: {
          id: `team-${key || "1"}`,
          worktree_path: worktree,
          idempotency_key: key,
          state: "Running",
          roles,
        },
        ...(fault === "idempotent-replay" ? { idempotent_replay: true } : {}),
      },
    }) + "\n"
  );
  process.exit(0);
}

process.stderr.write(`Unknown fake-se args: ${args.join(" ")}\n`);
process.exit(2);
