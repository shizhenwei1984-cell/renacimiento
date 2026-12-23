import fs from "node:fs";
import path from "node:path";

export function parseFrontmatter(skillMdPath) {
  const text = fs.readFileSync(skillMdPath, "utf8");
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  const fields = {};
  const rawLines = [];
  if (m) {
    for (const line of m[1].split("\n")) {
      rawLines.push(line);
      const idx = line.indexOf(":");
      if (idx > 0 && !line.startsWith(" ") && !line.startsWith("\t")) {
        fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
    }
  }
  return { fields, rawLines };
}

function buildCoreSkills(repoRoot) {
  const skillsRoot = path.join(repoRoot, "skills");
  return fs
    .readdirSync(skillsRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(skillsRoot, e.name, "SKILL.md")))
    .map((e) => {
      const dir = path.join(skillsRoot, e.name);
      const { fields, rawLines } = parseFrontmatter(path.join(dir, "SKILL.md"));
      return {
        canonicalName: e.name,
        sourceDir: dir,
        description: fields.description || "",
        disableModelInvocation: fields["disable-model-invocation"] === "true",
        frontmatterLines: rawLines,
        kind: "core",
      };
    })
    .sort((a, b) => a.canonicalName.localeCompare(b.canonicalName));
}

export function buildCanonicalInventory(repoRoot, adapter = null) {
  const coreSkills = buildCoreSkills(repoRoot);

  // Canonical setup name is ALWAYS "setup" in both unified and pinned modes (fixes B18)
  let setupSkill;
  if (adapter) {
    const setupMd = path.resolve(adapter.dir, adapter.manifest.setupSkill);
    const setupDir = path.dirname(setupMd);
    const { fields, rawLines } = parseFrontmatter(setupMd);
    setupSkill = {
      canonicalName: "setup",
      sourceDir: setupDir,
      description: fields.description || `Configure ${adapter.manifest.displayName} roles`,
      disableModelInvocation: true,
      frontmatterLines: rawLines,
      kind: "adapter_setup",
    };
  } else {
    setupSkill = {
      canonicalName: "setup",
      sourceDir: null,
      description:
        "Detect active ADE and configure role routing and optional project default ADE safely via two-phase plan/apply.",
      disableModelInvocation: true,
      frontmatterLines: [
        "name: setup",
        "description: Detect active ADE and configure role routing and optional project default ADE safely via two-phase plan/apply.",
        "disable-model-invocation: true",
      ],
      kind: "unified_setup",
    };
  }

  const referencedDocs = [
    { rel: "README.md", source: path.join(repoRoot, "README.md") },
    { rel: "docs/guide", source: path.join(repoRoot, "docs", "guide") },
  ].filter((d) => fs.existsSync(d.source));

  return {
    repoRoot,
    coreSkills,
    adapterSkills: [setupSkill],
    allSkills: [...coreSkills, setupSkill],
    referencedDocs,
  };
}

/**
 * Renders a thin SKILL.md entry preserving ALL allowed frontmatter fields verbatim
 * (including disable-model-invocation: true) while changing ONLY `name`.
 */
export function renderThinSkillEntry({
  installedName,
  skill,
  installMode = "unified",
  adapterId = null,
  canonicalCoreRoot,
  bundleRevision,
}) {
  const fmLines = [];
  let sawName = false;
  let sawDisable = false;

  for (const line of skill.frontmatterLines ?? []) {
    if (/^name:\s*/.test(line)) {
      fmLines.push(`name: ${installedName}`);
      sawName = true;
    } else {
      if (/^disable-model-invocation:\s*/.test(line)) sawDisable = true;
      fmLines.push(line);
    }
  }
  if (!sawName) fmLines.unshift(`name: ${installedName}`);
  if (!sawDisable && (skill.disableModelInvocation || skill.kind !== "core")) {
    fmLines.push("disable-model-invocation: true");
  }

  const cliPath = path.join(canonicalCoreRoot, "bin", "renacimiento.mjs");

  if (skill.kind === "unified_setup") {
    return [
      "---",
      ...fmLines,
      "---",
      `<!-- renacimiento-thin-entry schema=2 mode=unified canonical=setup bundleRevision=${bundleRevision} -->`,
      "",
      "# Renacimiento Unified Setup",
      "",
      "1. Resolve the active ADE (never guess): pass your active MCP server->tools JSON via stdin to:",
      `   \`node "${cliPath}" resolve-ade --mcp-inventory - --json\``,
      "   (or pass `--mcp-none` if zero MCP servers are active, or explicit `--adapter <id>`).",
      "2. Load ONLY `<canonicalCoreRoot>/adapters/<adapterId>/docs/role-config.md` for the resolved adapter.",
      `   - \`canonicalCoreRoot\`: \`${canonicalCoreRoot}\``,
      "3. Run two-phase setup strictly through the CLI (`setup plan` -> `setup apply --plan <file> --expect <digest>`, or `setup ade-default` / `setup trust --expect <reviewDigest>`).",
      "",
    ].join("\n");
  }

  if (skill.kind === "adapter_setup" && adapterId) {
    const setupRel = path.join(canonicalCoreRoot, "adapters", adapterId, "skills", "setup", "SKILL.md");
    return [
      "---",
      ...fmLines,
      "---",
      `<!-- renacimiento-thin-entry schema=2 mode=pinned adapter=${adapterId} canonical=setup bundleRevision=${bundleRevision} -->`,
      "",
      `1. Follow \`${setupRel}\` inside \`${canonicalCoreRoot}\`.`,
      `2. Execute setup commands strictly through \`node "${cliPath}" setup ... --adapter ${adapterId}\`.`,
      "",
    ].join("\n");
  }

  const coreSkillMd = path.join(canonicalCoreRoot, "skills", skill.canonicalName, "SKILL.md");
  if (installMode === "pinned" && adapterId) {
    return [
      "---",
      ...fmLines,
      "---",
      `<!-- renacimiento-thin-entry schema=2 mode=pinned adapter=${adapterId} canonical=${skill.canonicalName} bundleRevision=${bundleRevision} -->`,
      "",
      `1. Follow \`${coreSkillMd}\`, resolving all relative links, scripts, and sibling skills inside \`${path.join(canonicalCoreRoot, "skills")}\`.`,
      "2. Pure single-agent steps require no active ADE.",
      "3. Before any delegated dispatch, role routing, host transcript audit, or ADE setup step:",
      "   - If running as a delegated worker, use ONLY the pinned `WorkerContext` supplied in your brief (never re-detect and never inspect coordinator ledgers).",
      `   - Load \`${path.join(canonicalCoreRoot, "adapters", adapterId, "docs", "dispatch.md")}\` and \`${path.join(canonicalCoreRoot, "adapters", adapterId, "docs", "role-config.md")}\` lazily.`,
      `   - Execute host operations through \`node "${cliPath}" ... --adapter ${adapterId}\`.`,
      "",
    ].join("\n");
  }

  return [
    "---",
    ...fmLines,
    "---",
    `<!-- renacimiento-thin-entry schema=2 mode=unified canonical=${skill.canonicalName} bundleRevision=${bundleRevision} -->`,
    "",
    `1. Follow \`${coreSkillMd}\`, resolving all relative links, scripts, and sibling skills inside \`${path.join(canonicalCoreRoot, "skills")}\`.`,
    "2. Pure single-agent steps require no active ADE.",
    "3. Before any delegated dispatch, role routing, host transcript audit, or ADE setup step:",
    "   - If running as a delegated worker, use ONLY the pinned `WorkerContext` supplied in your brief (never re-detect and never inspect coordinator ledgers).",
    `   - If resuming an existing coordinator run, pass \`--run <runId>\` to \`${cliPath}\` (never re-detect).`,
    "   - Otherwise pass your active MCP server->tools JSON via stdin to:",
    `     \`node "${cliPath}" resolve-ade --mcp-inventory - --json\``,
    "     (or `--mcp-none` if zero MCP servers are active, or explicit `--adapter <id>`).",
    `   - Load ONLY \`${path.join(canonicalCoreRoot, "adapters")}/<adapterId>/docs/{dispatch,role-config,runtime}.md\` and execute host operations through \`${cliPath}\`.`,
    "",
  ].join("\n");
}
