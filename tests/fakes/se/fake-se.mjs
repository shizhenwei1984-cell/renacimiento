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
  process.stdout.write("se 0.9.0-fake\n");
  process.exit(0);
}

if (args[0] === "status" && args.includes("--json")) {
  process.stdout.write(JSON.stringify({ ok: true, terminalId: process.env.SUPER_ENGINEERING_TERMINAL_ID || "fake-term" }) + "\n");
  process.exit(0);
}

if (args[0] === "chat" && args[1] === "providers") {
  process.stdout.write(
    JSON.stringify({
      providers: [
        { id: "codex", vendor: "openai", models: ["m1", "m2"], reasoningLevels: ["low", "medium", "high"] },
        { id: "devin", vendor: "cognition", models: ["m2"], reasoningLevels: ["medium", "high"] },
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
  process.stdout.write(JSON.stringify({ teams: [] }) + "\n");
  process.exit(0);
}

if (args[0] === "team" && args[1] === "run") {
  const labels = [];
  const prompts = [];
  let key = null;
  for (let i = 2; i < args.length; i += 1) {
    if (args[i] === "--prompt-file" || args[i] === "--result-file") {
      process.stderr.write(`error: unsupported flag on se team run: ${args[i]}\n`);
      process.exit(2);
    }
    if (args[i] === "--label") labels.push(args[++i]);
    else if (args[i] === "--prompt") prompts.push(args[++i]);
    else if (args[i] === "--idempotency-key") key = args[++i];
  }
  if (labels.length === 0 || prompts.length !== labels.length) {
    process.stderr.write("error: se team run requires one --prompt TEXT per --label\n");
    process.exit(2);
  }
  const members = labels
    .filter((_, idx) => !(fault === "missing-role" && idx === labels.length - 1))
    .map((label, idx) => ({ label, id: `se-member-${idx + 1}`, model: "m1" }));
  process.stdout.write(JSON.stringify({ teamId: `team-${key || "1"}`, idempotencyKey: key, members }) + "\n");
  process.exit(0);
}

process.stderr.write(`Unknown fake-se args: ${args.join(" ")}\n`);
process.exit(2);
