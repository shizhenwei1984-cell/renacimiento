#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("paseo 1.0.0-fake\n");
  process.exit(0);
}
process.exit(2);
