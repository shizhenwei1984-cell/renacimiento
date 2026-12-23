import fs from "node:fs";
import path from "node:path";

const MD_LINK_RE = /!?\[[^\]]*\]\(([^)]+)\)/g;
const NAMED_SKILL_RE = /(?:\*\*([a-z0-9-]+)\*\*\s+skill|(?<![a-zA-Z0-9_/-])\/([a-z][a-z0-9-]+)\b|`([a-z][a-z0-9-]+)`\s+for\s+(?:how|why|the\s+shape))/g;

export function createInstallContext({
  installMode = "unified",
  prefix = "rn-",
  bundleRevision,
  canonicalCoreRoot,
  bundleCliPath = null,
  availableAdapters = [],
  pinnedAdapterId = null,
}) {
  if (!canonicalCoreRoot) {
    throw new Error("InstallContext requires canonicalCoreRoot");
  }
  const resolvedRoot = path.resolve(canonicalCoreRoot);
  return Object.freeze({
    installMode,
    prefix,
    bundleRevision: bundleRevision ?? null,
    canonicalCoreRoot: resolvedRoot,
    bundleCliPath: bundleCliPath ?? path.join(resolvedRoot, "bin", "renacimiento.mjs"),
    availableAdapters: Object.freeze([...availableAdapters]),
    pinnedAdapterId,
  });
}

export function createEntryContext({
  adapterId,
  adapterVersion,
  bundleRevision,
  canonicalCoreRoot,
  roleConfigRef = null,
  distributionMode,
}) {
  if (!adapterId || !canonicalCoreRoot) {
    throw new Error("EntryContext requires adapterId and canonicalCoreRoot");
  }
  const resolvedRoot = path.resolve(canonicalCoreRoot);
  return Object.freeze({
    adapterId,
    adapterVersion,
    bundleRevision,
    canonicalCoreRoot: resolvedRoot,
    roleConfigRef,
    distributionMode,
  });
}

function isInsideRoot(root, candidate) {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function resolveSkillTarget(entryContext, fromSkill, relativeTarget) {
  const fromDir = path.resolve(entryContext.canonicalCoreRoot, "skills", fromSkill);
  const cleaned = relativeTarget.split("#")[0].split("?")[0];
  const resolved = path.resolve(fromDir, cleaned);
  if (!isInsideRoot(entryContext.canonicalCoreRoot, resolved)) {
    throw new Error(`Target "${relativeTarget}" escapes canonicalCoreRoot`);
  }
  if (!fs.existsSync(resolved)) {
    throw new Error(`Target "${relativeTarget}" does not exist under canonicalCoreRoot`);
  }
  return {
    entryContext,
    absolutePath: resolved,
    relativeToCore: path.relative(entryContext.canonicalCoreRoot, resolved).replaceAll(path.sep, "/"),
  };
}

export function resolveTransitiveSkillGraph(entryContext) {
  const skillsRoot = path.join(entryContext.canonicalCoreRoot, "skills");
  const skillNames = fs
    .readdirSync(skillsRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(skillsRoot, e.name, "SKILL.md")))
    .map((e) => e.name)
    .sort();
  const skillSet = new Set(skillNames);

  const playbooksDir = path.join(skillsRoot, "poteto-mode", "playbooks");
  const playbookFiles = fs.existsSync(playbooksDir)
    ? fs
        .readdirSync(playbooksDir)
        .filter((f) => f.endsWith(".md"))
        .sort()
    : [];

  /** @type {Map<string, Set<string>>} */
  const edges = new Map();
  const unresolved = [];

  function addEdge(from, to) {
    if (!edges.has(from)) edges.set(from, new Set());
    if (from !== to) edges.get(from).add(to);
  }

  function scanMarkdown(nodeId, filePath) {
    const content = fs.readFileSync(filePath, "utf8");
    const lines = content.split("\n");
    let inFence = false;
    for (const line of lines) {
      if (line.trim().startsWith("```")) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;

      for (const m of line.matchAll(MD_LINK_RE)) {
        const raw = m[1].trim();
        if (!raw || raw.startsWith("http://") || raw.startsWith("https://") || raw.startsWith("#") || raw.includes("<")) {
          continue;
        }
        const target = raw.split("#")[0].split("?")[0];
        if (!target) continue;
        const abs = path.resolve(path.dirname(filePath), target);
        if (!isInsideRoot(entryContext.canonicalCoreRoot, abs) || !fs.existsSync(abs)) {
          unresolved.push({ from: nodeId, target: raw });
          continue;
        }
        const relToSkills = path.relative(skillsRoot, abs).replaceAll(path.sep, "/");
        if (!relToSkills.startsWith("..")) {
          if (relToSkills.endsWith("/SKILL.md")) {
            const targetSkill = relToSkills.slice(0, -"/SKILL.md".length);
            if (skillSet.has(targetSkill)) addEdge(nodeId, targetSkill);
          } else {
            addEdge(nodeId, relToSkills);
          }
        }
      }

      for (const m of line.matchAll(NAMED_SKILL_RE)) {
        const cand = m[1] || m[2] || m[3];
        if (!cand) continue;
        if (skillSet.has(cand)) {
          addEdge(nodeId, cand);
        } else if (skillSet.has(`principle-${cand}`)) {
          addEdge(nodeId, `principle-${cand}`);
        }
      }
    }
  }

  for (const name of skillNames) {
    scanMarkdown(name, path.join(skillsRoot, name, "SKILL.md"));
  }
  for (const pb of playbookFiles) {
    const pbId = `poteto-mode/playbooks/${pb}`;
    addEdge("poteto-mode", pbId);
    scanMarkdown(pbId, path.join(playbooksDir, pb));
  }

  function reachableFrom(start) {
    const visited = new Set();
    const queue = [start];
    while (queue.length > 0) {
      const cur = queue.shift();
      for (const nxt of edges.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    return [...visited].sort();
  }

  return {
    entryContext,
    skillCount: skillNames.length,
    playbookCount: playbookFiles.length,
    skillNames,
    playbookFiles,
    edges,
    unresolved,
    reachableFrom,
  };
}
