import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { discoverManifests, loadAdapter } from "../runtime/discovery.mjs";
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
import { listIncompleteJournals, readActiveMap, runSwapTransaction, updateActiveMap } from "./transaction.mjs";

function snapshotDirHashes(dir, onlyRelPaths = null) {
  const out = {};
  if (!dir || !fs.existsSync(dir)) return out;
  if (Array.isArray(onlyRelPaths)) {
    for (const rel of [...onlyRelPaths].sort()) {
      const full = path.join(dir, rel);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        const st = fs.statSync(full);
        const sha = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
        out[rel] = `file:${(st.mode & 0o777).toString(8)}:${sha}`;
      }
    }
    return out;
  }
  const walk = (cur, relPrefix = "") => {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        out[`${rel}/`] = "DIR";
        walk(full, rel);
      } else if (ent.isFile()) {
        const st = fs.statSync(full);
        const sha = crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex");
        out[rel] = `file:${(st.mode & 0o777).toString(8)}:${sha}`;
      } else {
        out[rel] = "NON_REGULAR";
      }
    }
  };
  walk(dir);
  return out;
}

function verifyDirMatchesInventory(dir, inventory) {
  if (!inventory || typeof inventory !== "object") {
    return { ok: false, reason: `Missing recorded file inventory for ${dir}` };
  }
  const actual = snapshotDirHashes(dir);
  const expectedKeys = Object.keys(inventory).sort();
  const actualKeys = Object.keys(actual).sort();
    for (const k of actualKeys) {
      if (!Object.hasOwn(inventory, k)) {
        return { ok: false, reason: `User-added file inside plugin directory: ${path.join(dir, k)}` };
      }
      const exp = inventory[k];
      const act = actual[k];
      // Support legacy bare-sha256 inventories from prior installs alongside versioned file:<mode>:<sha> (Astra R5)
      const matches =
        exp === act ||
        (typeof exp === "string" &&
          /^[0-9a-f]{64}$/i.test(exp) &&
          typeof act === "string" &&
          act.startsWith("file:") &&
          act.split(":")[2] === exp);
      if (!matches) {
        return { ok: false, reason: `User-modified file inside plugin directory: ${path.join(dir, k)}` };
      }
    }
  for (const k of expectedKeys) {
    if (!Object.hasOwn(actual, k)) {
      return { ok: false, reason: `Missing plugin file: ${path.join(dir, k)}` };
    }
  }
  return { ok: true };
}

function deepestExistingAncestor(p) {
  let cur = path.resolve(p);
  while (!fs.existsSync(cur) && path.dirname(cur) !== cur) {
    cur = path.dirname(cur);
  }
  return cur;
}

function makeInstallId({ targetDir, installMode, adapterId, prefix, profile }) {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ targetDir: path.resolve(targetDir), installMode, adapterId: adapterId ?? null, prefix, profile: profile ?? null }))
    .digest("hex")
    .slice(0, 16);
}

function txKeyForInstall({ targetDir, installMode, adapterId, prefix, profile }) {
  return makeInstallId({ targetDir, installMode, adapterId, prefix, profile }).slice(0, 12);
}

export function resolveDefaultTargetDir(repoRoot, { scope = "user", projectRoot = process.cwd() } = {}) {
  const loaders = loadMergedLoaderRoots(repoRoot, { scope, projectRoot });
  const sel = selectInstallRoots(loaders);
  return { destRoot: sel.selectedRoots[0] ?? null, warnings: sel.warnings };
}

export function resolveEffectivePrefix(repoRoot, { adapterId = null, prefix = undefined } = {}) {
  if (prefix !== undefined) return prefix;
  if (!adapterId) return "rn-";
  const { manifests } = discoverManifests(repoRoot, { includeFixtures: true });
  const entry = manifests.get(adapterId);
  return entry?.manifest?.defaultPrefix ?? `${adapterId}-`;
}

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
    const sel = resolveDefaultTargetDir(repoRoot, { scope, projectRoot });
    selectionWarnings = sel.warnings;
    if (!sel.destRoot) {
      return { status: "REFUSED", code: "TARGET_NOT_FOUND", cliExit: 4, reason: "No target skill root discovered; pass --target" };
    }
    destRoot = sel.destRoot;
  }
  destRoot = path.resolve(destRoot);

  // 3. Project-scope self-contained install MUST be git-ignored (checks enclosing git root, C10)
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

  const installId = makeInstallId({
    targetDir: destRoot,
    installMode,
    adapterId: effectiveAdapterId,
    prefix: effectivePrefix,
    profile,
  });
  const txKey = txKeyForInstall({
    targetDir: destRoot,
    installMode,
    adapterId: effectiveAdapterId,
    prefix: effectivePrefix,
    profile,
  });

  // Never run unlocked recovery before acquiring the tx lock (R2-08 / Astra #2)!
  // Recovery happens strictly inside runSwapTransaction's withFileLock, and --dry-run NEVER mutates disk.
  const inventory = buildCanonicalInventory(repoRoot, resolvedAdapter);
  const plan = inventory.allSkills.map((skill) => {
    const installedName = `${effectivePrefix}${skill.canonicalName}`;
    return {
      skill,
      installedName,
      destDir: path.join(destRoot, installedName),
    };
  });

  // Compute attachments early so server_verified / native_plugin preflight runs BEFORE mutating disk (R2-10 / Opus F3)
  const attachList = [...attach];
  if (
    resolvedAdapter &&
    (resolvedAdapter.manifest.distributionMode === "native_plugin" ||
      resolvedAdapter.manifest.distributionMode === "server_verified") &&
    !attachList.includes(resolvedAdapter.id)
  ) {
    attachList.push(resolvedAdapter.id);
  }

  for (const attachId of attachList) {
    const attAdapter = attachId === resolvedAdapter?.id ? resolvedAdapter : await loadAdapter(repoRoot, attachId);
    if (typeof attAdapter.driver.distribution?.preflightAttach === "function") {
      const pre = await attAdapter.driver.distribution.preflightAttach({
        repoRoot,
        dataRoot,
        targetDir: deepestExistingAncestor(destRoot),
        projectRoot,
        env: process.env,
      });
      if (pre.status === "BLOCKED") {
        return pre;
      }
    }
  }

  // 4. Preflight safety check on ALL planned destinations BEFORE mutating anything
  // (Skip only when an unrecovered journal exists for this exact txKey — locked recovery will restore/refuse it.)
  const priorJournalExists = fs.existsSync(path.join(dataRoot, "state", `tx-${txKey}.journal.json`));
  if (!priorJournalExists) {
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
  }

  if (dryRun) {
    const warnings = [...selectionWarnings];
    if (priorJournalExists) {
      warnings.push("INCOMPLETE_JOURNAL_PRESENT");
    }
    return {
      status: "DRY_RUN",
      cliExit: 0,
      installMode,
      adapterId: effectiveAdapterId,
      prefix: effectivePrefix,
      targetDir: destRoot,
      skillCount: plan.length,
      warnings,
    };
  }

  // 5. Build immutable content-addressed bundle (refuses reusing tampered bundle, C04)
  let bundle;
  try {
    bundle = buildImmutableBundle({
      repoRoot,
      bundlesParentDir,
      adapterId: effectiveAdapterId,
      explicitRevision: bundleRevision,
    });
  } catch (err) {
    return {
      status: err.code === "USER_EDITED_TARGET" || err.code === "SYMLINK_COLLISION" ? "REFUSED" : "FAILED_ROLLED_BACK",
      code: err.code ?? "INSTALL_ERROR",
      cliExit: err.code === "USER_EDITED_TARGET" || err.code === "SYMLINK_COLLISION" ? 4 : 5,
      reason: err.message,
    };
  }

  const destRootExistedBefore = fs.existsSync(destRoot);
  fs.mkdirSync(destRoot, { recursive: true });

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

  const priorRefs = listRefs(dataRoot).filter((r) => r.kind === "install" && r.refId === `install-${installId}`);
  const entryPaths = plan.map((p) => p.destDir);

  // 7. Execute crash-safe journaled swap transaction (re-runs safety preflight under lock AFTER recovery, N1)
  const tx = runSwapTransaction({
    dataRoot,
    targetDir: destRoot,
    txKey,
    ownerMeta: { installMode, adapterId: effectiveAdapterId, prefix: effectivePrefix, profile },
    items: swapItems,
    stageRoot,
    faultAtSwapIndex,
    onBeforeSwap: () => {
      for (const item of plan) {
        const check = inspectTargetSafety(item.destDir, effectiveAdapterId, effectivePrefix, {
          expectedInstallMode: installMode,
          expectedProfile: profile,
        });
        if (!check.ok) {
          return { ok: false, code: check.code, cliExit: 4, reason: check.reason, target: item.destDir };
        }
      }
      return { ok: true };
    },
    onCommitted: () => {
      addRef(dataRoot, bundle.bundleRevision, {
        refId: `install-${installId}`,
        kind: "install",
        installMode,
        adapterId: effectiveAdapterId,
        prefix: effectivePrefix,
        profile,
        targetPath: destRoot,
        entryPaths,
        expectedCount: plan.length,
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

  // 8. Process attachments (if post-swap attach blocks, safely roll back only unedited new entries & restore/undo attachment state, A/B/C)
  const attachments = [];
  const createdAttachOps = [];
  const warnings = [...selectionWarnings];
  const existingAttachRefsBefore = listRefs(dataRoot).filter((r) => r.kind === "attachment");

  for (const attachId of attachList) {
    const attAdapter = attachId === resolvedAdapter?.id ? resolvedAdapter : await loadAdapter(repoRoot, attachId);
    if (typeof attAdapter.driver.distribution?.attach === "function") {
      const priorSameRef = existingAttachRefsBefore.find(
        (r) => r.rev === bundle.bundleRevision && r.refId === `attach-${attachId}-${installId}`
      );
      const regFileCandidate = path.join(dataRoot, "registrations", `${attachId}.json`);
      const priorRegContent = fs.existsSync(regFileCandidate) ? fs.readFileSync(regFileCandidate, "utf8") : null;
      const pluginDirCandidate = path.join(dataRoot, "plugins", attachId, bundle.bundleRevision);
      const pluginExistedBefore = fs.existsSync(pluginDirCandidate);

      const attRes = await attAdapter.driver.distribution.attach({
        repoRoot,
        dataRoot,
        targetDir: destRoot,
        projectRoot,
        bundleRoot: bundle.bundleRoot,
        bundleRevision: bundle.bundleRevision,
        env: process.env,
      });
      if (attRes.status === "BLOCKED") {
        // Undo/restore any earlier attachments created in this loop (B, C, Astra-R4 #1 & #4)
        for (const op of [...createdAttachOps].reverse()) {
          if (op.priorSameRef) {
            addRef(dataRoot, op.priorSameRef.rev, op.priorSameRef);
          } else {
            removeRef(dataRoot, op.ref.rev, op.ref.refId);
            const remainingNow = listRefs(dataRoot).filter((r) => r.kind === "attachment");
            if (op.ref.registrationFile && fs.existsSync(op.ref.registrationFile)) {
              const curRegSha = crypto.createHash("sha256").update(fs.readFileSync(op.ref.registrationFile)).digest("hex");
              // Only modify/unlink registrationFile if it STILL matches the exact bytes written by this install attempt (Astra-R4 #1)
              if (curRegSha === op.writtenRegSha256) {
                if (op.priorRegContent !== null) {
                  fs.writeFileSync(op.ref.registrationFile, op.priorRegContent, "utf8");
                } else if (
                  !remainingNow.some((r) => r.registrationFile && path.resolve(r.registrationFile) === path.resolve(op.ref.registrationFile))
                ) {
                  fs.unlinkSync(op.ref.registrationFile);
                }
              }
            }
            if (
              op.ref.pluginDir &&
              !op.pluginExistedBefore &&
              fs.existsSync(op.ref.pluginDir) &&
              !remainingNow.some((r) => r.pluginDir && path.resolve(r.pluginDir) === path.resolve(op.ref.pluginDir))
            ) {
              const invOk = verifyDirMatchesInventory(op.ref.pluginDir, op.ref.pluginInventory);
              if (invOk.ok) {
                fs.rmSync(op.ref.pluginDir, { recursive: true, force: true });
              }
            }
          }
        }
        // Roll back newly committed entries on fresh install ONLY if each entry is still unedited/owned; clear ALL non-preserved plan entries from activeMap (including absent paths)
        if (priorRefs.length === 0) {
          const preservedEdited = [];
          const preservedSet = new Set();
          for (const item of plan) {
            if (!fs.existsSync(item.destDir)) continue;
            const safe = inspectTargetSafety(item.destDir, effectiveAdapterId, effectivePrefix, {
              expectedInstallMode: installMode,
              expectedProfile: profile,
            });
            if (!safe.ok) {
              preservedEdited.push({ target: item.destDir, code: safe.code, reason: safe.reason });
              preservedSet.add(item.destDir);
              continue;
            }
            fs.rmSync(item.destDir, { recursive: true, force: true });
          }
          updateActiveMap(dataRoot, (map) => {
            for (const item of plan) {
              if (!preservedSet.has(item.destDir)) delete map.entries[item.destDir];
            }
            return map;
          });
          if (preservedEdited.length === 0) {
            removeRef(dataRoot, bundle.bundleRevision, `install-${installId}`);
            if (!destRootExistedBefore && fs.existsSync(destRoot)) {
              try {
                if (fs.readdirSync(destRoot).length === 0) fs.rmdirSync(destRoot);
              } catch {
                // ignore
              }
            }
          } else {
            // Narrow install ref to ONLY the surviving preserved entries so removed paths never hide user files in source copy (Astra-R4 #3)
            addRef(dataRoot, bundle.bundleRevision, {
              refId: `install-${installId}`,
              kind: "install",
              installMode,
              adapterId: effectiveAdapterId,
              prefix: effectivePrefix,
              profile,
              targetPath: destRoot,
              entryPaths: preservedEdited.map((e) => e.target),
              expectedCount: preservedEdited.length,
              bundleRoot: bundle.bundleRoot,
            });
            return {
              ...attRes,
              preservedEdited,
              reason: `${attRes.reason}; preserved ${preservedEdited.length} concurrently edited entry(s)`,
            };
          }
        }
        return attRes;
      }
      if (attRes.warnings) warnings.push(...attRes.warnings);
      // Prefer digest computed from the exact serialized bytes at the writer so an early concurrent edit cannot become the baseline
      const writtenRegSha256 =
        attRes.registrationSha256 ??
        (attRes.registrationFile && fs.existsSync(attRes.registrationFile)
          ? crypto.createHash("sha256").update(fs.readFileSync(attRes.registrationFile)).digest("hex")
          : null);
      // Record ONLY files owned/written by attach() so pre-existing user files are NEVER adopted (R2-07)
      const pluginInventory = attRes.pluginDir
        ? snapshotDirHashes(attRes.pluginDir, Array.isArray(attRes.ownedFiles) ? attRes.ownedFiles : null)
        : null;
      const attRefRec = addRef(dataRoot, bundle.bundleRevision, {
        refId: `attach-${attachId}-${installId}`,
        kind: "attachment",
        installId,
        adapterId: attachId,
        targetPath: destRoot,
        bundleRoot: bundle.bundleRoot,
        pluginDir: attRes.pluginDir ?? null,
        pluginInventory,
        registrationFile: attRes.registrationFile ?? null,
      });
      createdAttachOps.push({ ref: attRefRec, priorSameRef, priorRegContent, writtenRegSha256, pluginExistedBefore });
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
  repoRoot = null,
  targetDir,
  dataRoot = resolveDataRoot(),
  adapterId = null,
  prefix = undefined,
  installMode = null,
  profile = null,
}) {
  const issues = [];
  let ownedCount = 0;
  let bundleRoot = null;
  const effectivePrefix = prefix !== undefined ? prefix : repoRoot ? resolveEffectivePrefix(repoRoot, { adapterId }) : adapterId ? `${adapterId}-` : "rn-";

  if (!targetDir || !fs.existsSync(targetDir)) {
    return { ok: false, cliExit: 1, ownedCount: 0, issues: [`Target directory missing: ${targetDir}`] };
  }

  // Flag any interrupted/unrecovered swap journals (C03)
  const incompleteJournals = listIncompleteJournals(dataRoot, targetDir);
  if (incompleteJournals.length > 0) {
    issues.push(`Incomplete installation transaction journal(s) detected (${incompleteJournals.length}); recovery required`);
  }

  const expectedMode = installMode ?? (adapterId ? "pinned" : "unified");
  const seenEntries = new Set();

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
      marker.prefix !== effectivePrefix ||
      marker.installMode !== expectedMode ||
      (marker.profile ?? null) !== (profile ?? null)
    ) {
      continue;
    }
    ownedCount += 1;
    seenEntries.add(path.resolve(full));
    const check = inspectTargetSafety(full, adapterId, effectivePrefix, {
      expectedInstallMode: expectedMode,
      expectedProfile: profile,
    });
    if (!check.ok) {
      issues.push(`${entry.name}: ${check.code} (${check.reason})`);
    }
    if (!bundleRoot && marker.bundleRevision) {
      const ref = listRefs(dataRoot, marker.bundleRevision).find(
        (r) => r.kind === "install" && r.targetPath === path.resolve(targetDir)
      );
      if (ref?.bundleRoot) bundleRoot = ref.bundleRoot;
    }
  }

  if (ownedCount === 0) {
    issues.push(`No installed skills found for mode=${expectedMode} adapter=${adapterId} prefix=${effectivePrefix}`);
  }

  // Verify complete expected inventory against active-map & install ref (catches half-installs & missing entries, C03)
  const activeMap = readActiveMap(dataRoot);
  for (const [entryPath, meta] of Object.entries(activeMap.entries ?? {})) {
    if (
      path.dirname(path.resolve(entryPath)) === path.resolve(targetDir) &&
      meta.installMode === expectedMode &&
      (meta.adapterId ?? null) === (adapterId ?? null) &&
      meta.prefix === effectivePrefix &&
      (meta.profile ?? null) === (profile ?? null) &&
      !seenEntries.has(path.resolve(entryPath))
    ) {
      issues.push(`Missing expected installed entry: ${path.basename(entryPath)}`);
    }
  }

  if (repoRoot) {
    const expectedTotal = buildCanonicalInventory(repoRoot, null).allSkills.length;
    if (ownedCount > 0 && ownedCount < expectedTotal) {
      issues.push(`Incomplete installation: found ${ownedCount}/${expectedTotal} expected entries`);
    }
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
  repoRoot = null,
  targetDir = null,
  projectRoot = process.cwd(),
  scope = "user",
  dataRoot = resolveDataRoot(),
  adapterId = null,
  prefix = undefined,
  installMode = null,
  profile = null,
  detach = [],
  dryRun = false,
}) {
  let destRoot = targetDir;
  if (!destRoot && repoRoot) {
    destRoot = resolveDefaultTargetDir(repoRoot, { scope, projectRoot }).destRoot;
  }
  if (!destRoot || !fs.existsSync(destRoot)) {
    return { status: "UNINSTALLED", cliExit: 0, removedCount: 0, detached: [] };
  }
  destRoot = path.resolve(destRoot);
  const expectedMode = installMode ?? (adapterId ? "pinned" : "unified");
  const effectivePrefix = prefix !== undefined ? prefix : repoRoot ? resolveEffectivePrefix(repoRoot, { adapterId }) : adapterId ? `${adapterId}-` : "rn-";

  const installId = makeInstallId({
    targetDir: destRoot,
    installMode: expectedMode,
    adapterId,
    prefix: effectivePrefix,
    profile,
  });

  // Helper to safely remove an attachment ref without deleting sibling-referenced or user-edited pluginDirs (R2-07)
  const removeAttachmentRefSafe = (ref) => {
    const remaining = listRefs(dataRoot).filter(
      (r) => r.kind === "attachment" && !(r.rev === ref.rev && r.refId === ref.refId)
    );
    if (ref.pluginDir && fs.existsSync(ref.pluginDir)) {
      const stillReferenced = remaining.some((r) => r.pluginDir && path.resolve(r.pluginDir) === path.resolve(ref.pluginDir));
      if (!stillReferenced) {
        const invCheck = verifyDirMatchesInventory(ref.pluginDir, ref.pluginInventory);
        if (!invCheck.ok) {
          return { ok: false, code: "USER_EDITED_TARGET", cliExit: 4, reason: invCheck.reason, target: ref.pluginDir };
        }
        fs.rmSync(ref.pluginDir, { recursive: true, force: true });
      }
    }
    if (ref.registrationFile && fs.existsSync(ref.registrationFile)) {
      const stillReferenced = remaining.some(
        (r) => r.registrationFile && path.resolve(r.registrationFile) === path.resolve(ref.registrationFile)
      );
      if (!stillReferenced) {
        fs.unlinkSync(ref.registrationFile);
      }
    }
    removeRef(dataRoot, ref.rev, ref.refId);
    return { ok: true };
  };

  // Detach-only mode: remove ONLY the requested adapter attachment(s), NEVER the 59 skill entries (C05 / R2-07)
  if (Array.isArray(detach) && detach.length > 0) {
    const detached = [];
    const allRefs = listRefs(dataRoot);
    for (const detachId of detach) {
      const matching = allRefs.filter(
        (r) => r.kind === "attachment" && r.adapterId === detachId && (!destRoot || r.targetPath === destRoot)
      );
      if (dryRun) {
        detached.push({ adapterId: detachId, wouldRemove: matching.length });
        continue;
      }
      for (const ref of matching) {
        const rm = removeAttachmentRefSafe(ref);
        if (!rm.ok) {
          return { status: "REFUSED", ...rm };
        }
      }
      detached.push({ adapterId: detachId, removedRefs: matching.length });
    }
    return { status: dryRun ? "DRY_RUN" : "DETACHED", cliExit: 0, removedCount: 0, detached };
  }

  const toRemove = [];
  const bundleRevs = new Set();

  for (const entry of fs.readdirSync(destRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const full = path.join(destRoot, entry.name);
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
      marker.prefix === effectivePrefix &&
      marker.installMode === expectedMode &&
      (marker.profile ?? null) === (profile ?? null)
    ) {
      const check = inspectTargetSafety(full, adapterId, effectivePrefix, {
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

  for (const rev of bundleRevs) {
    removeRef(dataRoot, rev, `install-${installId}`);
  }
  // Clean up ONLY attachments belonging to THIS exact installId when entries were actually uninstalled (N2 / R2-07)
  if (toRemove.length > 0) {
    const targetAttachRefs = listRefs(dataRoot).filter(
      (r) =>
        r.kind === "attachment" &&
        r.targetPath === destRoot &&
        (r.installId === installId || r.refId === `attach-${r.adapterId}-${installId}`)
    );
    for (const attRef of targetAttachRefs) {
      removeAttachmentRefSafe(attRef);
    }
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

export function doctorInstallation({ targetDir, adapterId, prefix, repoRoot = null }) {
  const dataRoot = path.join(path.dirname(path.resolve(targetDir)), ".renacimiento-data");
  return doctorDistribution({ repoRoot, targetDir, dataRoot, adapterId, prefix, installMode: "pinned" });
}

export function uninstallAdapter({ targetDir, adapterId, prefix, repoRoot = null }) {
  const dataRoot = path.join(path.dirname(path.resolve(targetDir)), ".renacimiento-data");
  return uninstallDistribution({ repoRoot, targetDir, dataRoot, adapterId, prefix, installMode: "pinned" });
}
