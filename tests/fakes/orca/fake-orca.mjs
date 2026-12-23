#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("orca-ide 2.0.0-fake\n");
  process.exit(0);
}
if (args[0] === "run-create") {
  process.stdout.write(JSON.stringify({ runId: "orca-run-1" }) + "\n");
  process.exit(0);
}
if (args[0] === "task-create") {
  const titleIdx = args.indexOf("--title");
  const title = titleIdx >= 0 ? args[titleIdx + 1] : "t";
  process.stdout.write(JSON.stringify({ taskId: `orca-task-${title}` }) + "\n");
  process.exit(0);
}
if (args[0] === "worker-start") {
  const taskIdx = args.indexOf("--task");
  const taskId = taskIdx >= 0 ? args[taskIdx + 1] : "t";
  process.stdout.write(JSON.stringify({ dispatchId: `orca-disp-${taskId}`, worktreePath: `/tmp/orca-wt-${taskId}` }) + "\n");
  process.exit(0);
}
if (args[0] === "worker-stop") {
  const taskIdx = args.indexOf("--task");
  const taskId = taskIdx >= 0 ? args[taskIdx + 1] : "t";
  process.stdout.write(JSON.stringify({ ok: true, taskId, stopped: true }) + "\n");
  process.exit(0);
}
if (args[0] === "dispatch-show") {
  process.stdout.write(JSON.stringify({ dispatches: [] }) + "\n");
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "models") {
  process.stdout.write(JSON.stringify({ peers: { codex: { vendor: "openai", models: ["m1"], effortLadder: ["low", "medium", "high"] } } }) + "\n");
  process.exit(0);
}
process.exit(2);
