#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("paseo 1.0.0-fake\n");
  process.exit(0);
}
if (args[0] === "skills" && args[1] === "verify") {
  const pathIdx = args.indexOf("--path");
  const targetPath = pathIdx >= 0 ? args[pathIdx + 1] : null;
  if (!targetPath || !fs.existsSync(targetPath)) {
    process.stdout.write(JSON.stringify({ server: "paseo", version: "1.0.0-fake", visible: false }) + "\n");
    process.exit(1);
  }
  process.stdout.write(
    JSON.stringify({
      server: "paseo",
      version: "1.0.0-fake",
      visible: true,
      verifiedPath: path.resolve(targetPath),
      providerReadable: true,
    }) + "\n"
  );
  process.exit(0);
}
process.exit(2);
