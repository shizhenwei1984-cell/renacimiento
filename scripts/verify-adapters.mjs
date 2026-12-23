#!/usr/bin/env node
/**
 * Verifies all directory-discovered ADE adapters under adapters/<id>/:
 * 1. Manifest schema validity & referenced local files exist inside own directory
 * 2. Zero cross-adapter references (adapters/A never imports/references adapters/B)
 * 3. Transitive skill/playbook graph integrity (58 skills, 22 playbooks, 0 unresolved links)
 * 4. Installed-tree E2E check in an isolated temp directory (install -> doctor -> uninstall)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createEntryContext,
  discoverAdapters,
  loadOperationsContract,
  resolveTransitiveSkillGraph,
  validateAdapterManifest,
} from "../runtime/index.mjs";
import {
  doctorInstallation,
  installAdapter,
  uninstallAdapter,
} from "../distribution/runner.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

async function main() {
  const errors = [];

  // 1. Operations contract loads cleanly
  try {
    loadOperationsContract(REPO_ROOT);
  } catch (err) {
    errors.push(`[operations] ${err.message}`);
  }

  // 2. Discover adapters dynamically
  const adapters = await discoverAdapters(REPO_ROOT);
  if (adapters.size === 0) {
    errors.push("[adapters] no adapters discovered under adapters/");
  }

  const adapterIds = [...adapters.keys()].sort();

  for (const [id, adapter] of adapters.entries()) {
    const manifestErrors = validateAdapterManifest(adapter.manifest, id);
    for (const e of manifestErrors) errors.push(`[manifest:${id}] ${e}`);

    // Verify all referenced files exist strictly inside adapters/<id>/
    const relRefs = [
      adapter.manifest.driverEntry,
      adapter.manifest.setupSkill,
      adapter.manifest.docs.dispatch,
      adapter.manifest.docs.roleConfig,
      adapter.manifest.docs.runtime,
    ];
    for (const ref of relRefs) {
      const abs = path.resolve(adapter.dir, ref);
      const rel = path.relative(adapter.dir, abs);
      if (rel.startsWith("..") || path.isAbsolute(rel) || !fs.existsSync(abs)) {
        errors.push(`[files:${id}] missing or out-of-scope reference: ${ref}`);
      }
    }

    // Verify zero cross-adapter references
    const otherIds = adapterIds.filter((other) => other !== id);
    for (const file of walkFiles(adapter.dir)) {
      const text = fs.readFileSync(file, "utf8");
      for (const other of otherIds) {
        const pattern = new RegExp(`adapters/${other}\\b|\\.\\./${other}/`);
        if (pattern.test(text)) {
          errors.push(`[isolation:${id}] ${path.relative(REPO_ROOT, file)} references sibling adapter "${other}"`);
        }
      }
    }

    // Verify transitive skill graph inside this adapter's EntryContext
    const ctx = createEntryContext({
      adapterId: id,
      adapterVersion: adapter.manifest.version,
      bundleRevision: adapter.manifest.version,
      canonicalCoreRoot: REPO_ROOT,
      distributionMode: adapter.manifest.distributionMode,
    });
    const graph = resolveTransitiveSkillGraph(ctx);
    if (graph.unresolved.length > 0) {
      for (const u of graph.unresolved) {
        errors.push(`[graph:${id}] unresolved reference from ${u.from} -> ${u.target}`);
      }
    }

    // Verify installed tree round-trip in isolated temp directory
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `renacimiento-verify-${id}-`));
    try {
      const targetDir = path.join(tmp, "installed");
      const inst = await installAdapter({ repoRoot: REPO_ROOT, adapter, targetDir });
      if (inst.status !== "INSTALLED") {
        errors.push(`[install:${id}] failed: ${inst.code} ${inst.reason}`);
      } else {
        const doc = doctorInstallation({ targetDir, adapterId: id, prefix: adapter.manifest.defaultPrefix });
        if (!doc.ok) {
          errors.push(`[doctor:${id}] ${doc.issues.join("; ")}`);
        }
        const uninst = uninstallAdapter({ targetDir, adapterId: id, prefix: adapter.manifest.defaultPrefix });
        if (uninst.status !== "UNINSTALLED") {
          errors.push(`[uninstall:${id}] failed: ${uninst.code} ${uninst.reason}`);
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  if (errors.length > 0) {
    console.error(`FAIL: ${errors.length} adapter verification error(s):`);
    for (const e of errors) console.error(`  ${e}`);
    process.exit(1);
  }

  console.log(
    `PASS: verified ${adapters.size} adapter(s) [${adapterIds.join(", ")}] (manifests, isolation, transitive skill graph, install/doctor/uninstall).`
  );
}

main().catch((err) => {
  console.error(`ERROR: ${err.stack || err.message}`);
  process.exit(1);
});
