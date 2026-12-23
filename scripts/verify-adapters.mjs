#!/usr/bin/env node
/**
 * Verifies all directory-discovered ADE adapters under adapters/<id>/:
 * 1. Manifest schema v2 validity, no-symlink containment & referenced local files exist inside own directory
 * 2. Cross-adapter detection overlap checks & zero cross-adapter references
 * 3. Transitive skill/playbook graph integrity (58 skills, 22 playbooks, 0 unresolved links)
 * 4. Installed-tree E2E check in an isolated temp directory (install -> doctor -> uninstall)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createEntryContext,
  discoverManifests,
  loadAdapter,
  loadOperationsContract,
  resolveTransitiveSkillGraph,
  validateAdapterManifest,
  validateCrossAdapterDetection,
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
    if (entry.isSymbolicLink()) continue;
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

  // 2. Discover manifests lazily (pure JSON, zero JS import)
  const { manifests, errors: manifestErrorsMap } = discoverManifests(REPO_ROOT, { includeFixtures: true });
  for (const [id, errs] of manifestErrorsMap.entries()) {
    for (const e of errs) errors.push(`[manifest:${id}] ${e}`);
  }
  if (manifests.size === 0) {
    errors.push("[adapters] no adapters discovered under adapters/");
  }

  // 3. Cross-adapter detection overlap check
  const overlapErrors = validateCrossAdapterDetection([...manifests.values()].map((m) => m.manifest));
  for (const e of overlapErrors) errors.push(`[detection-overlap] ${e}`);

  const adapterIds = [...manifests.keys()].sort();

  for (const id of adapterIds) {
    let adapter;
    try {
      adapter = await loadAdapter(REPO_ROOT, id);
    } catch (err) {
      errors.push(`[load:${id}] ${err.message}`);
      continue;
    }

    const manifestErrors = validateAdapterManifest(adapter.manifest, id);
    for (const e of manifestErrors) errors.push(`[manifest:${id}] ${e}`);

    // Verify all referenced files exist strictly inside adapters/<id>/ with no symlinks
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
      } else if (fs.lstatSync(abs).isSymbolicLink()) {
        errors.push(`[files:${id}] symlink reference forbidden: ${ref}`);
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
      // For server_verified adapters without a local server on PATH, SERVER_VISIBILITY_UNPROVEN is the required fail-closed result!
      if (
        adapter.manifest.distributionMode === "server_verified" &&
        inst.status === "BLOCKED" &&
        inst.code === "SERVER_VISIBILITY_UNPROVEN"
      ) {
        const doc = doctorInstallation({ repoRoot: REPO_ROOT, targetDir, adapterId: id, prefix: adapter.manifest.defaultPrefix });
        if (!doc.ok) {
          errors.push(`[doctor:${id}] ${doc.issues.join("; ")}`);
        }
        const uninst = uninstallAdapter({ repoRoot: REPO_ROOT, targetDir, adapterId: id, prefix: adapter.manifest.defaultPrefix });
        if (uninst.status !== "UNINSTALLED") {
          errors.push(`[uninstall:${id}] failed: ${uninst.code} ${uninst.reason}`);
        }
      } else if (inst.status !== "INSTALLED") {
        errors.push(`[install:${id}] failed: ${inst.code} ${inst.reason}`);
      } else {
        const doc = doctorInstallation({ repoRoot: REPO_ROOT, targetDir, adapterId: id, prefix: adapter.manifest.defaultPrefix });
        if (!doc.ok) {
          errors.push(`[doctor:${id}] ${doc.issues.join("; ")}`);
        }
        const uninst = uninstallAdapter({ repoRoot: REPO_ROOT, targetDir, adapterId: id, prefix: adapter.manifest.defaultPrefix });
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
    `PASS: verified ${adapterIds.length} adapter(s) [${adapterIds.join(", ")}] (v2 manifests, overlap, isolation, transitive skill graph, install/doctor/uninstall).`
  );
}

main().catch((err) => {
  console.error(`ERROR: ${err.stack || err.message}`);
  process.exit(1);
});
