#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const fault = process.env.FAKE_FAULT || "";

if (args[0] === "--version") {
  process.stdout.write("t3 1.2.0-fake\n");
  process.exit(0);
}

if (args[0] === "skills" && args[1] === "verify") {
  const pathIdx = args.indexOf("--path");
  const targetPath = pathIdx >= 0 ? args[pathIdx + 1] : null;
  if (!targetPath || !fs.existsSync(targetPath)) {
    process.stdout.write(JSON.stringify({ server: "t3-code", version: "1.2.0-fake", visible: false }) + "\n");
    process.exit(1);
  }
  process.stdout.write(
    JSON.stringify({
      server: "t3-code",
      version: "1.2.0-fake",
      visible: true,
      verifiedPath: path.resolve(targetPath),
      providerReadable: true,
    }) + "\n"
  );
  process.exit(0);
}

if (args[0] === "thread" && args[1] === "start") {
  process.stderr.write("Thread thr-t3-99\n");
  process.stdout.write("Run run-t3-current\nWorktree /tmp/fake-t3-wt-99\n");
  if (fault === "stale-exit-2") {
    process.exit(2);
  }
  process.exit(0);
}

if (args[0] === "thread" && args[1] === "show") {
  if (fault === "stale-exit-2") {
    // Pending request belongs to an EARLIER run, not run-t3-current!
    process.stdout.write(
      JSON.stringify({
        threadId: args[2],
        runs: ["run-t3-earlier", "run-t3-current"],
        pendingRequests: [{ requestId: "req-old-1", ownerRunId: "run-t3-earlier" }],
      }) + "\n"
    );
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ threadId: args[2], runs: ["run-t3-current"], pendingRequests: [] }) + "\n");
  process.exit(0);
}

process.exit(2);
