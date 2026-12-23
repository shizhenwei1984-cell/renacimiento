import fs from "node:fs";
import path from "node:path";

export function parseFrontmatter(skillMdPath) {
  const text = fs.readFileSync(skillMdPath, "utf8");
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  const fields = {};
  if (m) {
    for (const line of m[1].split("\n")) {
      const idx = line.indexOf(":");
      if (idx > 0 && !line.startsWith(" ") && !line.startsWith("\t")) {
        fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
    }
  }
  return fields;
}

export function buildCanonicalInventory(repoRoot, adapter) {
  const skillsRoot = path.join(repoRoot, "skills");
  const coreSkills = fs
    .readdirSync(skillsRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(skillsRoot, e.name, "SKILL.md")))
    .map((e) => {
      const dir = path.join(skillsRoot, e.name);
      const fm = parseFrontmatter(path.join(dir, "SKILL.md"));
      return {
        canonicalName: e.name,
        sourceDir: dir,
        description: fm.description || "",
        disableModelInvocation: fm["disable-model-invocation"] === "true",
        kind: "core",
      };
    })
    .sort((a, b) => a.canonicalName.localeCompare(b.canonicalName));

  const setupDir = path.resolve(adapter.dir, path.dirname(adapter.manifest.setupSkill));
  const setupMd = path.resolve(adapter.dir, adapter.manifest.setupSkill);
  const setupFm = parseFrontmatter(setupMd);
  const adapterSkills = [
    {
      canonicalName: setupFm.name || `${adapter.id}-setup`,
      sourceDir: setupDir,
      description: setupFm.description || `Configure ${adapter.manifest.displayName} roles`,
      disableModelInvocation: setupFm["disable-model-invocation"] === "true",
      kind: "adapter_setup",
    },
  ];

  const referencedDocs = [
    { rel: "README.md", source: path.join(repoRoot, "README.md") },
    { rel: "docs/guide", source: path.join(repoRoot, "docs", "guide") },
  ].filter((d) => fs.existsSync(d.source));

  return {
    repoRoot,
    coreSkills,
    adapterSkills,
    allSkills: [...coreSkills, ...adapterSkills],
    referencedDocs,
  };
}
