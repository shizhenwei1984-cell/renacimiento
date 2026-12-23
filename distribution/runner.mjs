import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { loadAdapter } from "../runtime/discovery.mjs";
import { resolveDataRoot } from "../runtime/ledger-store.mjs";
import { addRef, listRefs, removeRef } from "../runtime/refs.mjs";
import { buildImmutableBundle, garbageCollectBundles, verifyImmutableBundle } from "./bundle.mjs";
import { buildCanonicalInventory, renderThinSkillEntry } from "./inventory.mjs";
import {
  OWNER_MARKER_FILE,
  inspectTargetSafety,
  validateNameComponent,
  writeOwnershipMarker,
} from "./safety.mjs";
import { loadMergedLoaderRoots, selectInstallRoots, verifyGitIgnored } from "./targets.mjs";
import { runSwapTransaction, updateActiveMap } from "./transaction.mjs";

function makeInstallId({ targetDir, installMode, adapterId, prefix, profile }) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ targetDir: path.resolve(targetDir), installMode, adapterId: adapterId ?? null, prefix, profile: profile ?? null }))
    .digest("hex")
    .slice(0, 16);
}

function txKeyForTarget(targetDir) {
  return crypto.createHash("sha256").update(path.resolve(targetDir)).digest("hex").slice(0, 12);
}

/**
 * Unified (default, adapterId=null) or pinned (adapterId=<id>) safe installation.
 * - Uses immutable content-addressed bundle (0 broken links)
 * - Preserves verbatim frontmatter (including disable-model-invocation: true)
 * - Uses crash-safe per-FS journaled swap transactions
 * - Tracks install & attachment refs in <dataRoot>/refs/<rev>/
 */
export async function installDistribution({
  repoRoot,
  adapterId = null,
  adapter = null,
  targetDir = null,
  projectRoot = process.cwd(),
  scope = "user",
  selfContained = false,
  prefix = undefined,
  profile = null,
  dataRoot = resolveDataRoot(),
  bundleRevision = null,
  attach = [],
  dryRun = false,
  faultAtSwapIndex = null,
}) {
  const resolvedAdapter = adapter ?? (adapterId ? await loadAdapter(repoRoot, adapterId) : null);
  const installMode = resolvedAdapter ? "pinned" : "unified";
  const effectiveAdapterId = resolvedAdapter ? resolvedAdapter.id : null;
  const effectivePrefix = prefix !== undefined ? prefix : resolvedAdapter ? resolvedAdapter.manifest.defaultPrefix : "rn-";

  // 1. Validate component grammar before any mkdir (fixes B16)
  const prefixCheck = validateNameComponent(effectivePrefix, { allowEmpty: true, label: "prefix" });
  if (!prefixCheck.ok) return { status: "REFUSED", cliExit: 4, ...prefixCheck };
  if (profile !== null) {
    const profCheck = validateNameComponent(profile, { allowEmpty: false, label: "profile" });
    if (!profCheck.ok) return { status: "REFUSED", cliExit: 4, ...profCheck };
  }

  // 2. Resolve target directory if omitted
  let destRoot = targetDir;
  let selectionWarnings = [];
  if (!destRoot) {
    const loaders = loadMergedLoaderRoots(repoRoot, { scope, projectRoot });
    const sel = selectInstallRoots(loaders);
    selectionWarnings = sel.warnings;
    if (sel.selectedRoots.length === 0) {
      return { status: "REFUSED", code: "TARGET_NOT_FOUND", cliExit: 4, reason: "No target skill root discovered; pass --target" };
    }
    destRoot = sel.selectedRoots[0];
  }
  destRoot = path.resolve(destRoot);

  // 3. Project-scope self-contained install MUST be git-ignored (prevents blinding/source contamination)
  if (scope === "project" && selfContained) {
    const ig = verifyGitIgnored(projectRoot, destRoot);
    if (!ig.ok) return { status: "REFUSED", ...ig };
    const bundleParentCheck = verifyGitIgnored(projectRoot, path.join(projectRoot, ".renacimiento"));
    if (!bundleParentCheck.ok) return { status: "REFUSED", ...bundleParentCheck };
  }

  const distributionMode =
    selfContained && scope === "project"
      ? "owned_tree"
      : resolvedAdapter
        ? resolvedAdapter.manifest.distributionMode
        : "pointer_stub";

  const bundlesParentDir =
    selfContained && scope === "project"
      ? path.join(projectRoot, ".renacimiento", "bundles")
      : path.join(dataRoot, "bundles");

  const inventory = buildCanonicalInventory(repoRoot, resolvedAdapter);
  const plan = inventory.allSkills.map((skill) => {
    const installedName = `${effectivePrefix}${skill.canonicalName}`;
    return {
      skill,
      installedName,
      destDir: path.join(destRoot, installedName),
    };
  });

  // 4. Preflight safety check on ALL planned destinations BEFORE mutating anything
  for (const item of plan) {
    const check = inspectTargetSafety(item.destDir, effectiveAdapterId, effectivePrefix, {
      expectedInstallMode: installMode,
      expectedProfile: profile,
    });
    if (!check.ok) {
      return {
        status: "REFUSED",
        code: check.code,
        cliExit: 4,
        reason: check.reason,
        target: item.destDir,
      };
    }
  }

  if (dryRun) {
    return {
      status: "DRY_RUN",
      cliExit: 0,
      installMode,
      adapterId: effectiveAdapterId,
      prefix: effectivePrefix,
      targetDir: destRoot,
      skillCount: plan.length,
      warnings: selectionWarnings,
    };
  }

  // 5. Build immutable content-addressed bundle (outside scanned skill roots)
  const bundle = buildImmutableBundle({
    repoRoot,
    bundlesParentDir,
    adapterId: effectiveAdapterId,
    explicitRevision: bundleRevision,
  });

  fs.mkdirSync(destRoot, { recursive: true });
  const installId = makeInstallId({
    targetDir: destRoot,
    installMode,
    adapterId: effectiveAdapterId,
    prefix: effectivePrefix,
    profile,
  });

  // 6. Stage thin entries on the SAME filesystem as destRoot
  const stageRoot = fs.mkdtempSync(path.join(destRoot, `.renacimiento-stage-`));
  const swapItems = [];
  try {
    for (const item of plan) {
      const stagedDir = path.join(stageRoot, item.installedName);
      fs.mkdirSync(stagedDir, { recursive: true, mode: 0o755 });
      const content = renderThinSkillEntry({
        installedName: item.installedName,
        skill: item.skill,
        installMode,
        adapterId: effectiveAdapterId,
        canonicalCoreRoot: bundle.bundleRoot,
        bundleRevision: bundle.bundleRevision,
      });
      fs.writeFileSync(path.join(stagedDir, "SKILL.md"), content, { encoding: "utf8", mode: 0o644 });
      writeOwnershipMarker(stagedDir, {
        installMode,
        adapterId: effectiveAdapterId,
        includedAdapters: bundle.includedAdapters,
        prefix: effectivePrefix,
        profile,
        canonicalName: item.skill.canonicalName,
        distributionMode,
        bundleRevision: bundle.bundleRevision,
        installId,
      });
      swapItems.push({ installedName: item.installedName, stagedDir, destDir: item.destDir });
    }
  } catch (err) {
    if (fs.existsSync(stageRoot)) fs.rmSync(stageRoot, { recursive: true, force: true });
    return { status: "FAILED_ROLLED_BACK", code: err.code ?? "INSTALL_ERROR", cliExit: 5, reason: err.message };
  }

  // Track previous refs for this installId so we can remove old rev ref after commit
  const priorRefs = listRefs(dataRoot).filter((r) => r.kind === "install" && r.refId === `install-${installId}`);

  // 7. Execute crash-safe journaled swap transaction
  const tx = runSwapTransaction({
    dataRoot,
    targetDir: destRoot,
    txKey: txKeyForTarget(destRoot),
    items: swapItems,
    stageRoot,
    faultAtSwapIndex,
    onCommitted: () => {
      addRef(dataRoot, bundle.bundleRevision, {
        refId: `install-${installId}`,
        kind: "install",
        installMode,
        adapterId: effectiveAdapterId,
        prefix: effectivePrefix,
        profile,
        targetPath: destRoot,
        bundleRoot: bundle.bundleRoot,
      });
      for (const oldRef of priorRefs) {
        if (oldRef.rev !== bundle.bundleRevision) {
          removeRef(dataRoot, oldRef.rev, oldRef.refId);
        }
      }
      updateActiveMap(dataRoot, (map) => {
        for (const item of plan) {
          map.entries[path.join(destRoot, item.installedName)] = {
            installMode,
            adapterId: effectiveAdapterId,
            prefix: effectivePrefix,
            profile,
            bundleRevision: bundle.bundleRevision,
            bundleRoot: bundle.bundleRoot,
          };
        }
        return map;
      });
    },
  });

  if (tx.status !== "COMMITTED") {
    return tx;
  }

  // 8. Process optional adapter attachments (--attach orca,paseo,t3-code) without duplicating 59 entries
  const attachments = [];
  const warnings = [...selectionWarnings];
  for (const attachId of attach) {
    const attAdapter = await loadAdapter(repoRoot, attachId);
    if (typeof attAdapter.driver.distribution?.attach === "function") {
      const attRes = await attAdapter.driver.distribution.attach({
        repoRoot,
        dataRoot,
        targetDir: destRoot,
        bundleRoot: bundle.bundleRoot,
        bundleRevision: bundle.bundleRevision,
      });
      if (attRes.status === "BLOCKED") {
        return attRes;
      }
      if (attRes.warnings) warnings.push(...attRes.warnings);
      addRef(dataRoot, bundle.bundleRevision, {
        refId: `attach-${attachId}-${installId}`,
        kind: "attachment",
        adapterId: attachId,
        targetPath: destRoot,
        bundleRoot: bundle.bundleRoot,
      });
      attachments.push({ adapterId: attachId, ...attRes });
    }
  }

  garbageCollectBundles(dataRoot, { bundlesParentDir, keepPrevious: 1 });

  return {
    status: "INSTALLED",
    cliExit: 0,
    installMode,
    adapterId: effectiveAdapterId,
    prefix: effectivePrefix,
    profile,
    distributionMode,
    targetDir: destRoot,
    bundleRevision: bundle.bundleRevision,
    bundleRoot: bundle.bundleRoot,
    includedAdapters: bundle.includedAdapters,
    skillCount: plan.length,
    attachments,
    warnings,
  };
}

export function doctorDistribution({
  targetDir,
  dataRoot = resolveDataRoot(),
  adapterId = null,
  prefix = "rn-",
  installMode = null,
  profile = null,
}) {
  const issues = [];
  let ownedCount = 0;
  let bundleRoot = null;
  if (!fs.existsSync(targetDir)) {
    return { ok: false, cliExit: 1, ownedCount: 0, issues: [`Target directory missing: ${targetDir}`] };
  }

  const expectedMode = installMode ?? (adapterId ? "pinned" : "unified");
  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const full = path.join(targetDir, entry.name);
    const markerPath = path.join(full, OWNER_MARKER_FILE);
    if (!fs.existsSync(markerPath)) continue;
    let marker;
    try {
      marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    } catch {
      issues.push(`Corrupt marker: ${markerPath}`);
      continue;
    }
    if (
      (marker.adapterId ?? null) !== (adapterId ?? null) ||
      marker.prefix !== prefix ||
      marker.installMode !== expectedMode ||
      (marker.profile ?? null) !== (profile ?? null)
    ) {
      continue;
    }
    ownedCount += 1;
    const check = inspectTargetSafety(full, adapterId, prefix, {
      expectedInstallMode: expectedMode,
      expectedProfile: profile,
    });
    if (!check.ok) {
      issues.push(`${entry.name}: ${check.code} (${check.reason})`);
    }
    if (!bundleRoot && marker.bundleRevision) {
      const ref = listRefs(dataRoot, marker.bundleRevision).find((r) => r.kind === "install" && r.targetPath === path.resolve(targetDir));
      if (ref?.bundleRoot) bundleRoot = ref.bundleRoot;
    }
  }

  if (ownedCount === 0) {
    issues.push(`No installed skills found for mode=${expectedMode} adapter=${adapterId} prefix=${prefix}`);
  }
  if (bundleRoot) {
    const bCheck = verifyImmutableBundle(bundleRoot);
    if (!bCheck.ok) {
      issues.push(`Bundle ${bundleRoot}: ${bCheck.code} (${bCheck.reason})`);
    }
  }

  return { ok: issues.length === 0, cliExit: issues.length === 0 ? 0 : 1, ownedCount, bundleRoot, issues };
}

export function uninstallDistribution({
  targetDir,
  dataRoot = resolveDataRoot(),
  adapterId = null,
  prefix = "rn-",
  installMode = null,
  profile = null,
  dryRun = false,
}) {
  if (!fs.existsSync(targetDir)) {
    return { status: "UNINSTALLED", cliExit: 0, removedCount: 0 };
  }
  const expectedMode = installMode ?? (adapterId ? "pinned" : "unified");
  const toRemove = [];
  const bundleRevs = new Set();

  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const full = path.join(targetDir, entry.name);
    const markerPath = path.join(full, OWNER_MARKER_FILE);
    if (!fs.existsSync(markerPath)) continue;
    let marker;
    try {
      marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    } catch {
      return { status: "REFUSED", code: "CORRUPT_MARKER", cliExit: 4, reason: `Corrupt marker: ${markerPath}` };
    }
    if (
      (marker.adapterId ?? null) === (adapterId ?? null) &&
      marker.prefix === prefix &&
      marker.installMode === expectedMode &&
      (marker.profile ?? null) === (profile ?? null)
    ) {
      const check = inspectTargetSafety(full, adapterId, prefix, {
        expectedInstallMode: expectedMode,
        expectedProfile: profile,
      });
      if (!check.ok) {
        return { status: "REFUSED", code: check.code, cliExit: 4, reason: check.reason, target: full };
      }
      toRemove.push(full);
      if (marker.bundleRevision) bundleRevs.add(marker.bundleRevision);
    }
  }

  if (dryRun) {
    return { status: "DRY_RUN", cliExit: 0, wouldRemoveCount: toRemove.length };
  }

  for (const dir of toRemove) {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const installId = makeInstallId({
    targetDir,
    installMode: expectedMode,
    adapterId,
    prefix,
    profile,
  });
  for (const rev of bundleRevs) {
    removeRef(dataRoot, rev, `install-${installId}`);
  }
  updateActiveMap(dataRoot, (map) => {
    for (const dir of toRemove) delete map.entries[dir];
    return map;
  });
  garbageCollectBundles(dataRoot, { keepPrevious: 0 });

  return { status: "UNINSTALLED", cliExit: 0, removedCount: toRemove.length };
}

export function packDistribution({ repoRoot, adapterId = null, outDir }) {
  const absOut = path.resolve(outDir);
  if (fs.existsSync(absOut)) {
    return { status: "REFUSED", code: "FOREIGN_COLLISION", cliExit: 4, reason: `--out directory already exists: ${absOut}` };
  }
  const bundle = buildImmutableBundle({
    repoRoot,
    bundlesParentDir: path.dirname(absOut),
    adapterId,
    explicitRevision: path.basename(absOut),
  });
  return { status: "PACKED", cliExit: 0, ...bundle };
}

// Backwards-compatible Slice 1 entrypoints backed by the hardened Slice 2 engine
export async function installAdapter({
  repoRoot,
  adapter,
  targetDir,
  prefix = adapter.manifest.defaultPrefix,
  bundleRevision = adapter.manifest.version,
}) {
  const dataRoot = path.join(path.dirname(path.resolve(targetDir)), ".renacimiento-data");
  return installDistribution({
    repoRoot,
    adapter,
    targetDir,
    prefix,
    bundleRevision,
    dataRoot,
  });
}

export function doctorInstallation({ targetDir, adapterId, prefix }) {
  const dataRoot = path.join(path.dirname(path.resolve(targetDir)), ".renacimiento-data");
  return doctorDistribution({ targetDir, dataRoot, adapterId, prefix, installMode: "pinned" });
}

export function uninstallAdapter({ targetDir, adapterId, prefix }) {
  const dataRoot = path.join(path.dirname(path.resolve(targetDir)), ".renacimiento-data");
  return uninstallDistribution({ targetDir, dataRoot, adapterId, prefix, installMode: "pinned" });
}
