import fs from "node:fs";
import path from "node:path";

import { buildCanonicalInventory } from "./inventory.mjs";
import {
  OWNER_MARKER_FILE,
  copyTreePreservingMode,
  inspectTargetSafety,
  writeOwnershipMarker,
} from "./safety.mjs";

function installedSkillName(skill, prefix) {
  if (skill.kind === "adapter_setup") {
    return skill.canonicalName.startsWith(prefix) ? skill.canonicalName : `${prefix}${skill.canonicalName}`;
  }
  return `${prefix}${skill.canonicalName}`;
}

function renderPointerStub({ installedName, skill, adapter, repoRoot, bundleRevision }) {
  const desc = skill.description || `"${installedName}"`;
  const lines = [
    "---",
    `name: ${installedName}`,
    `description: ${desc}`,
  ];
  if (skill.disableModelInvocation) {
    lines.push("disable-model-invocation: true");
  }
  lines.push(
    "---",
    "",
    `<!-- renacimiento-entry adapter=${adapter.id} version=${adapter.manifest.version} revision=${bundleRevision} mode=pointer_stub -->`,
    `Canonical core root: \`${repoRoot}\``,
    `Adapter docs root: \`${adapter.dir}\``,
    "",
    `Bind EntryContext to adapter \`${adapter.id}\` at \`${repoRoot}\` and follow \`${path.join(skill.sourceDir, "SKILL.md")}\`.`,
    `When an operation delegates, resolves roles, reads transcripts, or writes project skills, load \`${path.join(adapter.dir, adapter.manifest.docs.dispatch)}\` and \`${path.join(adapter.dir, adapter.manifest.docs.roleConfig)}\` lazily.`,
    ""
  );
  return lines.join("\n");
}

function rewriteOwnedTreeFrontmatter(skillMdPath, installedName, adapter, bundleRevision) {
  const original = fs.readFileSync(skillMdPath, "utf8");
  const updated = original.replace(/^name:\s*.+$/m, `name: ${installedName}`);
  const header = `\n<!-- renacimiento-entry adapter=${adapter.id} version=${adapter.manifest.version} revision=${bundleRevision} mode=owned_tree -->\n`;
  const m = updated.match(/^---\n[\s\S]*?\n---\n?/);
  if (m) {
    fs.writeFileSync(skillMdPath, m[0] + header + updated.slice(m[0].length), "utf8");
  } else {
    fs.writeFileSync(skillMdPath, header + updated, "utf8");
  }
}

export async function installAdapter({
  repoRoot,
  adapter,
  targetDir,
  prefix = adapter.manifest.defaultPrefix,
  bundleRevision = adapter.manifest.version,
}) {
  fs.mkdirSync(targetDir, { recursive: true });
  const inventory = buildCanonicalInventory(repoRoot, adapter);
  const mode = adapter.manifest.distributionMode;

  // Phase 1: Pre-flight safety & collision check across ALL planned targets before mutating anything
  const plan = inventory.allSkills.map((skill) => {
    const installedName = installedSkillName(skill, prefix);
    return {
      skill,
      installedName,
      destDir: path.join(targetDir, installedName),
    };
  });

  for (const item of plan) {
    const check = inspectTargetSafety(item.destDir, adapter.id, prefix);
    if (!check.ok) {
      return {
        status: "REFUSED",
        code: check.code,
        reason: check.reason,
        target: item.destDir,
      };
    }
  }

  // Phase 2: Atomic staging inside a temp staging dir, then swap with rollback on error
  const stageRoot = fs.mkdtempSync(path.join(targetDir, `.renacimiento-stage-${adapter.id}-`));
  const backups = [];
  const committed = [];

  try {
    for (const item of plan) {
      const stagedDir = path.join(stageRoot, item.installedName);
      fs.mkdirSync(stagedDir, { recursive: true });

      if (mode === "pointer_stub") {
        const stubContent = renderPointerStub({
          installedName: item.installedName,
          skill: item.skill,
          adapter,
          repoRoot,
          bundleRevision,
        });
        fs.writeFileSync(path.join(stagedDir, "SKILL.md"), stubContent, "utf8");
      } else {
        // owned_tree (or native_plugin / server_registered fallback) copies full tree preserving scripts/modes
        copyTreePreservingMode(item.skill.sourceDir, stagedDir);
        rewriteOwnedTreeFrontmatter(path.join(stagedDir, "SKILL.md"), item.installedName, adapter, bundleRevision);
      }

      writeOwnershipMarker(stagedDir, {
        adapterId: adapter.id,
        prefix,
        canonicalName: item.skill.canonicalName,
        distributionMode: mode,
        bundleRevision,
      });
    }

    // Also preserve referenced docs (README.md, docs/guide/) for owned_tree so poteto-help links remain intact
    if (mode === "owned_tree") {
      const docsBundleDir = path.join(targetDir, ".renacimiento-bundle-docs", adapter.id);
      const stagedDocsDir = path.join(stageRoot, "__bundle_docs__");
      fs.mkdirSync(stagedDocsDir, { recursive: true });
      for (const doc of inventory.referencedDocs) {
        const dst = path.join(stagedDocsDir, doc.rel);
        const st = fs.statSync(doc.source);
        if (st.isDirectory()) {
          copyTreePreservingMode(doc.source, dst);
        } else {
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(doc.source, dst);
        }
      }
      fs.mkdirSync(path.dirname(docsBundleDir), { recursive: true });
      if (fs.existsSync(docsBundleDir)) fs.rmSync(docsBundleDir, { recursive: true, force: true });
      fs.renameSync(stagedDocsDir, docsBundleDir);
    }

    // Swap staged skill directories into place
    for (const item of plan) {
      const stagedDir = path.join(stageRoot, item.installedName);
      if (fs.existsSync(item.destDir)) {
        const backupDir = path.join(stageRoot, `__backup__${item.installedName}`);
        fs.renameSync(item.destDir, backupDir);
        backups.push({ destDir: item.destDir, backupDir });
      }
      fs.renameSync(stagedDir, item.destDir);
      committed.push(item.destDir);
    }

    fs.rmSync(stageRoot, { recursive: true, force: true });
    return {
      status: "INSTALLED",
      adapterId: adapter.id,
      prefix,
      distributionMode: mode,
      skillCount: plan.length,
    };
  } catch (err) {
    // Atomic rollback on any mid-install error
    for (const dir of committed) {
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
    for (const b of backups) {
      if (fs.existsSync(b.backupDir)) fs.renameSync(b.backupDir, b.destDir);
    }
    if (fs.existsSync(stageRoot)) fs.rmSync(stageRoot, { recursive: true, force: true });
    return {
      status: "FAILED_ROLLED_BACK",
      code: "INSTALL_ERROR",
      reason: err.message,
    };
  }
}

export function doctorInstallation({ targetDir, adapterId, prefix }) {
  const issues = [];
  let ownedCount = 0;
  if (!fs.existsSync(targetDir)) {
    return { ok: false, ownedCount: 0, issues: [`Target directory missing: ${targetDir}`] };
  }
  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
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
    if (marker.adapterId !== adapterId || marker.prefix !== prefix) continue;
    ownedCount += 1;
    const check = inspectTargetSafety(full, adapterId, prefix);
    if (!check.ok) {
      issues.push(`${entry.name}: ${check.code} (${check.reason})`);
    }
  }
  if (ownedCount === 0) {
    issues.push(`No installed skills found for adapter=${adapterId} prefix=${prefix}`);
  }
  return { ok: issues.length === 0, ownedCount, issues };
}

export function uninstallAdapter({ targetDir, adapterId, prefix }) {
  if (!fs.existsSync(targetDir)) {
    return { status: "UNINSTALLED", removedCount: 0 };
  }
  const toRemove = [];
  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const full = path.join(targetDir, entry.name);
    const markerPath = path.join(full, OWNER_MARKER_FILE);
    if (!fs.existsSync(markerPath)) continue;
    const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
    if (marker.adapterId === adapterId && marker.prefix === prefix) {
      const check = inspectTargetSafety(full, adapterId, prefix);
      if (!check.ok) {
        return { status: "REFUSED", code: check.code, reason: check.reason, target: full };
      }
      toRemove.push(full);
    }
  }
  for (const dir of toRemove) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const docsDir = path.join(targetDir, ".renacimiento-bundle-docs", adapterId);
  if (fs.existsSync(docsDir)) {
    fs.rmSync(docsDir, { recursive: true, force: true });
  }
  return { status: "UNINSTALLED", removedCount: toRemove.length };
}
