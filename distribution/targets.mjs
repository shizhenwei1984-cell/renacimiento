import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import { discoverManifests } from "../runtime/discovery.mjs";

export function expandHome(p, homeDir = os.homedir()) {
  if (p === "~") return homeDir;
  if (p.startsWith("~/")) return path.join(homeDir, p.slice(2));
  return p;
}

/**
 * Loads base harness-roots.json merged additively with adapter-contributed harnessRoots from adapter.json v2.
 */
export function loadMergedLoaderRoots(repoRoot, { scope = "user", homeDir = os.homedir(), projectRoot = process.cwd() } = {}) {
  const baseFile = path.join(repoRoot, "distribution", "harness-roots.json");
  const base = fs.existsSync(baseFile) ? JSON.parse(fs.readFileSync(baseFile, "utf8")) : { loaders: [] };
  const byLoader = new Map();

  function ingest(list) {
    for (const item of list ?? []) {
      if (item.scope !== scope) continue;
      const resolvedRoots = (item.roots ?? []).map((r) =>
        scope === "user" ? path.resolve(expandHome(r, homeDir)) : path.resolve(projectRoot, r)
      );
      const prev = byLoader.get(item.loaderId) ?? [];
      byLoader.set(item.loaderId, [...new Set([...prev, ...resolvedRoots])]);
    }
  }

  ingest(base.loaders);
  const { manifests } = discoverManifests(repoRoot, { includeFixtures: false });
  for (const entry of manifests.values()) {
    ingest(entry.manifest.harnessRoots);
  }

  return [...byLoader.entries()].map(([loaderId, roots]) => ({ loaderId, scope, roots }));
}

/**
 * Loader-visibility-aware root selection:
 * Picks a covering root set while explicitly minimizing duplicate visible entries per loader,
 * and reports any irreducible overlap via DUPLICATE_VISIBILITY_WARNING.
 */
export function selectInstallRoots(loaders) {
  if (!Array.isArray(loaders) || loaders.length === 0) {
    return { ok: true, selectedRoots: [], duplicateLoaders: [], warnings: [] };
  }

  const normalized = loaders.map((l) => ({
    loaderId: l.loaderId,
    roots: [...new Set(l.roots.map((r) => path.resolve(r)))],
  }));

  const uncovered = new Set(normalized.map((l) => l.loaderId));
  const selected = [];

  while (uncovered.size > 0) {
    const candidates = new Map();
    for (const l of normalized) {
      if (!uncovered.has(l.loaderId)) continue;
      for (const r of l.roots) {
        candidates.set(r, (candidates.get(r) ?? 0) + 1);
      }
    }
    // Score each candidate root: maximize newly covered loaders, minimize extra duplicates on already-covered loaders
    let bestRoot = null;
    let bestScore = -Infinity;
    for (const [root, newlyCovered] of candidates.entries()) {
      let extraDups = 0;
      for (const l of normalized) {
        if (!uncovered.has(l.loaderId) && l.roots.includes(root)) extraDups += 1;
      }
      const score = newlyCovered * 10 - extraDups * 3;
      if (score > bestScore || (score === bestScore && root < bestRoot)) {
        bestScore = score;
        bestRoot = root;
      }
    }
    if (!bestRoot) break;
    selected.push(bestRoot);
    for (const l of normalized) {
      if (l.roots.includes(bestRoot)) uncovered.delete(l.loaderId);
    }
  }

  const duplicateLoaders = [];
  for (const l of normalized) {
    const visibleCount = selected.filter((r) => l.roots.includes(r)).length;
    if (visibleCount > 1) duplicateLoaders.push(l.loaderId);
  }

  const warnings = duplicateLoaders.length > 0 ? ["DUPLICATE_VISIBILITY_WARNING"] : [];
  return {
    ok: true,
    selectedRoots: selected.sort(),
    duplicateLoaders: duplicateLoaders.sort(),
    warnings,
  };
}

/**
 * Parses `wsl.exe --list` output (stripping UTF-16 NUL bytes & BOM cleanly).
 */
export function parseWslDistroOutput(raw) {
  return String(raw)
    .replace(/\uFEFF/g, "")
    .replace(/\0/g, "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Distinguishes stopped WSL distros (WSL_DISTRO_STOPPED, never auto-started) from absent distros (TARGET_NOT_FOUND).
 */
export function classifyWslDistro({ requested, allDistros = [], runningDistros = [] }) {
  if (runningDistros.includes(requested)) {
    return { ok: true, code: null, distro: requested };
  }
  if (allDistros.includes(requested)) {
    return {
      ok: false,
      code: "WSL_DISTRO_STOPPED",
      cliExit: 4,
      reason: `WSL distro "${requested}" is stopped; start it manually before installing`,
    };
  }
  return {
    ok: false,
    code: "TARGET_NOT_FOUND",
    cliExit: 4,
    reason: `WSL distro "${requested}" does not exist`,
  };
}

/**
 * Verifies a project-scope self-contained target directory is git-ignored
 * so untracked bundle/skill files never pollute source digests or blinded snapshots.
 */
export function verifyGitIgnored(projectRoot, targetDir) {
  const absProject = path.resolve(projectRoot);
  const absTarget = path.resolve(targetDir);
  // Find enclosing git repo root even when projectRoot is a subdirectory below repo root (C10)
  let gitTop = null;
  try {
    gitTop = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: absProject,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return { ok: true }; // Not inside a git repo
  }
  const realGitTop = fs.realpathSync(gitTop);
  const realTarget = fs.existsSync(absTarget) ? fs.realpathSync(absTarget) : absTarget;
  // Normalize macOS /var -> /private/var on non-existent target by realpathing deepest existing ancestor
  let normTarget = realTarget;
  if (!fs.existsSync(absTarget)) {
    let cur = absTarget;
    const suffix = [];
    while (!fs.existsSync(cur) && path.dirname(cur) !== cur) {
      suffix.unshift(path.basename(cur));
      cur = path.dirname(cur);
    }
    if (fs.existsSync(cur)) {
      normTarget = path.join(fs.realpathSync(cur), ...suffix);
    }
  }
  const rel = path.relative(realGitTop, normTarget).replaceAll(path.sep, "/");
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: true }; // Target is outside git repo
  }
  const probeBase = rel.replace(/\/$/, "");
  // Probe directory root plus representative skill, marker, script, and license paths so selective ignores cannot expose bundle files (I / R2-12)
  const probePaths = [
    `${probeBase}/`,
    `${probeBase}/SKILL.md`,
    `${probeBase}/rn-probe/SKILL.md`,
    `${probeBase}/rn-probe/.renacimiento-owner.json`,
    `${probeBase}/adapters/octopus/driver.mjs`,
    `${probeBase}/LICENSE`,
    `${probeBase}/bundles/rev-probe/LICENSE`,
    `${probeBase}/bundles/rev-probe/adapters/octopus/driver.mjs`,
    `${probeBase}/__renacimiento_probe__/probe.bin`,
  ];
  try {
    for (const pp of probePaths) {
      execFileSync("git", ["check-ignore", "-q", pp], {
        cwd: realGitTop,
        stdio: ["ignore", "pipe", "pipe"],
      });
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      code: "PROJECT_TARGET_NOT_IGNORED",
      cliExit: 4,
      reason: `Project target "${rel}" is not git-ignored in repo ${realGitTop}; add "${rel}/" to .gitignore before installing`,
      suggestedGitignoreLine: `${rel}/`,
    };
  }
}
