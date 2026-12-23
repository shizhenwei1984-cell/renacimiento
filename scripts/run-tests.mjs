#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TESTS_DIR = path.join(REPO_ROOT, "tests");

const args = process.argv.slice(2);
const filterFiles = args.filter((a) => !a.startsWith("--"));

let testFiles;
if (filterFiles.length > 0) {
  testFiles = filterFiles.map((f) => path.resolve(REPO_ROOT, f));
} else {
  testFiles = fs
    .readdirSync(TESTS_DIR, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".test.mjs"))
    .map((e) => path.join(TESTS_DIR, e.name))
    .sort();
}

if (testFiles.length === 0) {
  console.error("No test files found.");
  process.exit(1);
}

const res = spawnSync(process.execPath, ["--test", ...testFiles], {
  cwd: REPO_ROOT,
  stdio: "inherit",
});

process.exit(res.status ?? 1);
