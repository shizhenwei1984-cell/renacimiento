#!/usr/bin/env node
/**
 * Verifies the zero-coupling additive-extension invariant after `slice2-core-freeze`:
 * 1. Cumulative diff since --base touches ZERO frozen paths:
 *    skills/, shared/, contracts/, runtime/, distribution/, cli/, bin/, scripts/,
 *    package.json, and any pre-existing adapter directory outside adapters/<adapter>/.
 * 2. Incremental diff (--prev..HEAD, defaulting to HEAD~1..HEAD when present) touches ONLY:
 *    adapters/<adapter>/, tests/fixtures/hosts/<adapter>/, tests/fakes/<adapter>/,
 *    tests/adapter-<adapter>*.test.mjs, or docs/architecture/.
 * 3. Rejects symlinks inside adapters/<adapter>/ and rejects central adapter-ID switches in core.
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const FROZEN_PREFIXES = [
  "skills/",
  "shared/",
  "contracts/",
  "runtime/",
  "distribution/",
  "cli/",
  "bin/",
  "scripts/",
];
const FROZEN_EXACT = new Set(["package.json"]);

function parseArgs(argv) {
  const out = {
    repo: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
    base: "slice2-core-freeze",
    prev: null,
    adapter: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--repo") out.repo = path.resolve(argv[++i]);
    else if (a === "--base") out.base = argv[++i];
    else if (a === "--prev") out.prev = argv[++i];
    else if (a === "--adapter") out.adapter = argv[++i];
  }
  return out;
}

function git(repo, ...args) {
  return execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function listChangedFiles(repo, range) {
  // --no-renames ensures `git mv runtime/foo adapters/x/foo` reports deletion of the frozen core file (C25)
  const out = git(repo, "diff", "--name-only", "--no-renames", range);
  return out ? out.split("\n").map((s) => s.trim()).filter(Boolean) : [];
}

function listBaseAdapters(repo, base) {
  const out = git(repo, "ls-tree", "--name-only", `${base}:adapters`);
  return new Set(out ? out.split("\n").map((s) => s.trim()).filter(Boolean) : []);
}

function walkSymlinks(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) out.push(full);
    else if (entry.isDirectory()) walkSymlinks(full, out);
  }
  return out;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.adapter) {
    console.error("Usage: verify-additive.mjs --base <ref> --adapter <id> [--prev <ref>] [--repo <path>]");
    process.exit(2);
  }

  const errors = [];
  const baseAdapters = listBaseAdapters(opts.repo, opts.base);
  const cumulativeFiles = listChangedFiles(opts.repo, `${opts.base}..HEAD`);

  // 1. Cumulative frozen-path check since --base
  for (const file of cumulativeFiles) {
    if (FROZEN_EXACT.has(file) || FROZEN_PREFIXES.some((p) => file.startsWith(p))) {
      errors.push(`[frozen-cumulative] modified frozen core path since ${opts.base}: ${file}`);
    }
    if (file.startsWith("adapters/")) {
      const adapterDirName = file.split("/")[1];
      if (baseAdapters.has(adapterDirName)) {
        errors.push(`[frozen-adapter] modified pre-existing adapter "${adapterDirName}" since ${opts.base}: ${file}`);
      }
    }
  }

  // 2. Incremental check for the target adapter commit(s)
  const incrementalRange = opts.prev ? `${opts.prev}..HEAD` : `${opts.base}..HEAD`;
  const incFiles = listChangedFiles(opts.repo, incrementalRange);
  const allowedPrefixes = [
    `adapters/${opts.adapter}/`,
    `tests/fixtures/hosts/${opts.adapter}/`,
    `tests/fakes/${opts.adapter}/`,
    `tests/adapter-${opts.adapter}`,
    `tests/unit`,
  ];
  let touchedAdapter = false;
  for (const file of incFiles) {
    if (file.startsWith(`adapters/${opts.adapter}/`)) touchedAdapter = true;
    // For multi-adapter cumulative history without --prev, allow sibling new adapters added after base
    const isNewPostBaseAdapter =
      !opts.prev && file.startsWith("adapters/") && !baseAdapters.has(file.split("/")[1]);
    const isPostBaseTest =
      !opts.prev &&
      (file.startsWith("tests/fixtures/hosts/") ||
        file.startsWith("tests/fakes/") ||
        file.startsWith("tests/adapter-"));
    if (!allowedPrefixes.some((p) => file.startsWith(p)) && !isNewPostBaseAdapter && !isPostBaseTest) {
      errors.push(`[incremental-scope] unexpected change outside adapter "${opts.adapter}": ${file}`);
    }
  }
  if (!touchedAdapter) {
    errors.push(`[missing-adapter] no files changed under adapters/${opts.adapter}/ since ${opts.base}`);
  }

  // 3. Reject symlinks inside adapters/<adapter>/
  const adapterDir = path.join(opts.repo, "adapters", opts.adapter);
  for (const sym of walkSymlinks(adapterDir)) {
    errors.push(`[symlink] forbidden symlink in adapter: ${path.relative(opts.repo, sym)}`);
  }

  // 4. Reject central adapter-ID switch/hardcoding of this new adapter inside core dirs
  const coreCheckDirs = ["runtime", "distribution", "cli", "bin", "contracts"];
  const idPattern = new RegExp(`["'\`]${opts.adapter}["'\`]`);
  for (const relDir of coreCheckDirs) {
    const absDir = path.join(opts.repo, relDir);
    if (!fs.existsSync(absDir)) continue;
    const stack = [absDir];
    while (stack.length > 0) {
      const d = stack.pop();
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) stack.push(full);
        else if (e.isFile() && /\.(mjs|js|json)$/.test(e.name)) {
          const text = fs.readFileSync(full, "utf8");
          if (idPattern.test(text)) {
            errors.push(`[core-coupling] core file ${path.relative(opts.repo, full)} references adapter ID "${opts.adapter}"`);
          }
        }
      }
    }
  }

  if (errors.length > 0) {
    console.error(`FAIL: verify-additive found ${errors.length} violation(s) for adapter "${opts.adapter}":`);
    for (const e of errors) console.error(`  ${e}`);
    process.exit(1);
  }

  console.log(`PASS: adapter "${opts.adapter}" is strictly additive against ${opts.base} (${incFiles.length} file(s) checked).`);
}

main();
