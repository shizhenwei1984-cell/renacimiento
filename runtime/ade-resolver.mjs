import fs from "node:fs";
import path from "node:path";

import { discoverManifests } from "./discovery.mjs";
import { resolveConfigRoot } from "./ledger-store.mjs";
import { checkProjectTrust } from "./trust.mjs";

function matchRule(rule, env, mcpInventory) {
  if (rule.tier === "session_env") {
    if (!Array.isArray(rule.envPresent) || rule.envPresent.length === 0) return null;
    const hit = rule.envPresent.filter((k) => typeof env[k] === "string" && env[k].trim() !== "");
    if (hit.length > 0) {
      return {
        route: rule.route,
        tier: "session_env",
        evidence: hit.map((k) => `env:${k}`),
      };
    }
    return null;
  }

  if (rule.tier === "session_mcp") {
    if (!mcpInventory || mcpInventory.state !== "reported" || !mcpInventory.servers) return null;
    const entries = Object.entries(mcpInventory.servers);
    for (const [serverName, tools] of entries) {
      const toolSet = new Set(Array.isArray(tools) ? tools : []);
      if (rule.mcpServer && serverName !== rule.mcpServer) continue;
      if (Array.isArray(rule.mcpRequiredTools) && rule.mcpRequiredTools.length > 0) {
        if (!rule.mcpRequiredTools.every((t) => toolSet.has(t))) continue;
      } else if (!rule.mcpServer) {
        continue;
      }
      return {
        route: rule.route,
        tier: "session_mcp",
        evidence: [`mcp:${serverName}`],
      };
    }
    return null;
  }

  return null;
}

function evaluateDeclarativeTier1(manifests, env, mcpInventory) {
  const byAdapter = new Map();
  for (const [id, entry] of manifests.entries()) {
    const rules = entry.manifest.detection?.rules ?? [];
    for (const rule of rules) {
      if (rule.autoBindAllowed !== true) continue;
      const m = matchRule(rule, env, mcpInventory);
      if (!m) continue;
      if (!byAdapter.has(id)) byAdapter.set(id, []);
      byAdapter.get(id).push(m);
    }
  }
  return byAdapter;
}

function listDeclaredRoutes(manifest) {
  const routes = new Set();
  for (const r of manifest.detection?.rules ?? []) {
    if (r.route) routes.add(r.route);
  }
  return [...routes];
}

function buildDocsPaths(adapterDir, manifest) {
  return {
    dispatch: path.resolve(adapterDir, manifest.docs.dispatch),
    roleConfig: path.resolve(adapterDir, manifest.docs.roleConfig),
    runtime: path.resolve(adapterDir, manifest.docs.runtime),
  };
}

/**
 * Pure declarative runtime ADE resolver (zero adapter JS imports during resolution).
 * Enforces strict Tier 0 > Tier 1 > Tier 2 precedence and three-valued MCP inventory.
 */
export function resolveActiveAde({
  repoRoot,
  explicitAdapter = null,
  explicitRoute = null,
  pinnedAdapterId = null,
  env = process.env,
  mcpInventory = { state: "unreported" },
  projectRoot = process.cwd(),
  configRoot = resolveConfigRoot(env),
  includeFixtures = false,
}) {
  const { manifests } = discoverManifests(repoRoot, { includeFixtures });
  const availableAdapters = [...manifests.keys()].sort();
  const tier1Matches = evaluateDeclarativeTier1(manifests, env, mcpInventory);

  // Tier 0 precedence: --adapter > pinnedAdapterId > RENACIMIENTO_ADE
  let selectedId = null;
  let selectionSource = null;
  if (explicitAdapter) {
    selectedId = explicitAdapter;
    selectionSource = "explicit_flag";
  } else if (pinnedAdapterId) {
    selectedId = pinnedAdapterId;
    selectionSource = "pinned_entry";
  } else if (typeof env.RENACIMIENTO_ADE === "string" && env.RENACIMIENTO_ADE.trim() !== "") {
    selectedId = env.RENACIMIENTO_ADE.trim();
    selectionSource = "env_override";
  }

  if (selectedId) {
    const entry = manifests.get(selectedId);
    if (!entry) {
      return {
        status: "BLOCKED",
        code: "ADAPTER_NOT_FOUND",
        cliExit: 3,
        reason: `Unknown adapter "${selectedId}". Available adapters: ${availableAdapters.join(", ")}`,
        availableAdapters,
      };
    }

    const declaredRoutes = listDeclaredRoutes(entry.manifest);
    let route = explicitRoute ?? null;
    if (route) {
      if (declaredRoutes.length > 0 && !declaredRoutes.includes(route)) {
        return {
          status: "BLOCKED",
          code: "HOST_CAPABILITY_MISSING",
          cliExit: 3,
          reason: `Adapter "${selectedId}" does not declare route "${route}". Declared: ${declaredRoutes.join(", ")}`,
        };
      }
    } else {
      const ownMatches = tier1Matches.get(selectedId) ?? [];
      const mcpMatch = ownMatches.find((m) => m.tier === "session_mcp");
      if (mcpMatch) {
        route = mcpMatch.route;
      } else if (ownMatches.length === 1) {
        route = ownMatches[0].route;
      } else if (declaredRoutes.length === 1) {
        route = declaredRoutes[0];
      } else if (declaredRoutes.length > 1) {
        return {
          status: "BLOCKED",
          code: "AMBIGUOUS_ACTIVE_ADE",
          cliExit: 3,
          reason: `Adapter "${selectedId}" has multiple routes (${declaredRoutes.join(", ")}); specify --route <r>`,
          routes: declaredRoutes,
        };
      } else {
        route = "default";
      }
    }

    const warnings = [];
    const conflictingLive = [...tier1Matches.keys()].filter((id) => id !== selectedId);
    if (conflictingLive.length > 0) {
      warnings.push("ADE_OVERRIDE_CONFLICTS_WITH_SESSION");
    }

    return {
      status: "RESOLVED",
      code: null,
      cliExit: 0,
      adapterId: selectedId,
      adapterVersion: entry.manifest.version,
      route,
      selectionSource,
      evidence: (tier1Matches.get(selectedId) ?? []).flatMap((m) => m.evidence),
      conflictingLiveAdapters: conflictingLive,
      warnings,
      docs: buildDocsPaths(entry.dir, entry.manifest),
      availableAdapters,
    };
  }

  // Tier 1: Live active session signals (session_mcp U session_env)
  if (mcpInventory.state === "unreported") {
    // Missing MCP inventory cannot silently let an env-only ADE win in a nested session
    const envOnlyMatches = [...tier1Matches.keys()];
    return {
      status: "BLOCKED",
      code: "SESSION_SIGNALS_INCOMPLETE",
      cliExit: 3,
      reason:
        envOnlyMatches.length > 0
          ? `Observed env signal(s) for [${envOnlyMatches.join(", ")}] while MCP inventory was unreported; pass --mcp-inventory - or --mcp-none, or explicit --adapter <id>`
          : "MCP inventory was not reported; pass --mcp-inventory - or --mcp-none, or explicit --adapter <id>",
      observedEnvAdapters: envOnlyMatches,
      availableAdapters,
    };
  }

  if (tier1Matches.size >= 2) {
    const conflicts = [...tier1Matches.entries()].map(([id, ms]) => ({
      adapterId: id,
      evidence: ms.flatMap((m) => m.evidence),
    }));
    return {
      status: "BLOCKED",
      code: "AMBIGUOUS_ACTIVE_ADE",
      cliExit: 3,
      reason: `Multiple active ADEs detected (${conflicts.map((c) => c.adapterId).join(", ")}); disambiguate with --adapter <id>`,
      conflicts,
      availableAdapters,
    };
  }

  if (tier1Matches.size === 1) {
    const [[adapterId, matches]] = [...tier1Matches.entries()];
    const entry = manifests.get(adapterId);
    const mcpMatches = matches.filter((m) => m.tier === "session_mcp");
    const envMatches = matches.filter((m) => m.tier === "session_env");
    const autoBindRoutes = new Set(matches.map((m) => m.route));
    const declaredRoutes = listDeclaredRoutes(entry.manifest);

    let chosenRoute = explicitRoute ?? null;
    if (chosenRoute) {
      if (!declaredRoutes.includes(chosenRoute)) {
        return {
          status: "BLOCKED",
          code: "HOST_CAPABILITY_MISSING",
          cliExit: 3,
          reason: `Adapter "${adapterId}" does not declare route "${chosenRoute}". Declared: ${declaredRoutes.join(", ")}`,
        };
      }
      if (!autoBindRoutes.has(chosenRoute)) {
        return {
          status: "BLOCKED",
          code: "HOST_CAPABILITY_MISSING",
          cliExit: 3,
          reason: `Route "${chosenRoute}" on "${adapterId}" is not auto-bindable at Tier 1; pass explicit --adapter ${adapterId} --route ${chosenRoute}`,
        };
      }
    } else {
      if (mcpMatches.length === 1) {
        chosenRoute = mcpMatches[0].route;
      } else if (mcpMatches.length > 1) {
        return {
          status: "BLOCKED",
          code: "AMBIGUOUS_ACTIVE_ADE",
          cliExit: 3,
          reason: `Adapter "${adapterId}" matched multiple session_mcp routes; pass --route <r>`,
        };
      } else if (envMatches.length === 1) {
        chosenRoute = envMatches[0].route;
      } else {
        return {
          status: "BLOCKED",
          code: "AMBIGUOUS_ACTIVE_ADE",
          cliExit: 3,
          reason: `Adapter "${adapterId}" matched multiple session_env routes; pass --route <r>`,
        };
      }
    }

    return {
      status: "RESOLVED",
      code: null,
      cliExit: 0,
      adapterId,
      adapterVersion: entry.manifest.version,
      route: chosenRoute,
      selectionSource: "tier1_session",
      evidence: matches.flatMap((m) => m.evidence),
      warnings: [],
      docs: buildDocsPaths(entry.dir, entry.manifest),
      availableAdapters,
    };
  }

  // Tier 2: Optional local-path-scoped trusted project default (.renacimiento/ade.json)
  if (projectRoot) {
    const adeDefaultPath = path.join(projectRoot, ".renacimiento", "ade.json");
    if (fs.existsSync(adeDefaultPath)) {
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(adeDefaultPath, "utf8"));
      } catch (err) {
        return {
          status: "BLOCKED",
          code: "INVALID_ROLE_CONFIG",
          cliExit: 3,
          reason: `Invalid JSON in .renacimiento/ade.json: ${err.message}`,
        };
      }
      if (raw.schemaVersion !== 1 || typeof raw.defaultAdapter !== "string") {
        return {
          status: "BLOCKED",
          code: "INVALID_ROLE_CONFIG",
          cliExit: 3,
          reason: `.renacimiento/ade.json must have schemaVersion=1 and defaultAdapter`,
        };
      }
      const trustCheck = checkProjectTrust({
        configRoot,
        projectRoot,
        filePath: adeDefaultPath,
        fileKind: "ade_default",
        adapterId: raw.defaultAdapter,
        profile: raw.profile ?? null,
      });
      if (!trustCheck.trusted) {
        return {
          status: "BLOCKED",
          code: "PROJECT_CONFIG_UNTRUSTED",
          cliExit: 3,
          reason: trustCheck.reason,
          reviewDigest: trustCheck.reviewDigest,
        };
      }
      const entry = manifests.get(raw.defaultAdapter);
      if (!entry) {
        return {
          status: "BLOCKED",
          code: "ADAPTER_NOT_FOUND",
          cliExit: 3,
          reason: `Trusted .renacimiento/ade.json points to unknown adapter "${raw.defaultAdapter}"`,
          availableAdapters,
        };
      }
      const declaredRoutes = listDeclaredRoutes(entry.manifest);
      const rules = entry.manifest.detection?.rules ?? [];
      const requestedRoute = explicitRoute ?? raw.route ?? null;
      let route = requestedRoute;
      if (route) {
        if (declaredRoutes.length > 0 && !declaredRoutes.includes(route)) {
          return {
            status: "BLOCKED",
            code: "HOST_CAPABILITY_MISSING",
            cliExit: 3,
            reason: `Adapter "${raw.defaultAdapter}" does not declare route "${route}". Declared: ${declaredRoutes.join(", ")}`,
          };
        }
        const matchingRule = rules.find((r) => r.route === route);
        if (matchingRule && matchingRule.autoBindAllowed === false && !explicitRoute) {
          return {
            status: "BLOCKED",
            code: "HOST_CAPABILITY_MISSING",
            cliExit: 3,
            reason: `Route "${route}" on "${raw.defaultAdapter}" is Tier-0-only (autoBindAllowed=false); pass explicit --adapter ${raw.defaultAdapter} --route ${route}`,
          };
        }
      } else if (declaredRoutes.length === 1) {
        route = declaredRoutes[0];
      } else if (declaredRoutes.length > 1) {
        return {
          status: "BLOCKED",
          code: "AMBIGUOUS_ACTIVE_ADE",
          cliExit: 3,
          reason: `Adapter "${raw.defaultAdapter}" has multiple routes (${declaredRoutes.join(", ")}); specify --route <r> or configure route in .renacimiento/ade.json`,
          routes: declaredRoutes,
        };
      } else {
        route = "default";
      }
      return {
        status: "RESOLVED",
        code: null,
        cliExit: 0,
        adapterId: raw.defaultAdapter,
        adapterVersion: entry.manifest.version,
        route,
        selectionSource: "tier2_project_default",
        evidence: [`project_default:${adeDefaultPath}`],
        warnings: [],
        docs: buildDocsPaths(entry.dir, entry.manifest),
        availableAdapters,
      };
    }
  }

  return {
    status: "BLOCKED",
    code: "ADE_UNRESOLVED",
    cliExit: 3,
    reason: `No active ADE detected. Pass --adapter <id> (available: ${availableAdapters.join(", ")}) or configure trusted .renacimiento/ade.json.`,
    availableAdapters,
  };
}

/**
 * Validates a resumed run against its ledger-pinned replay domain without stranding explicit --adapter runs.
 */
export function validateResumePin({
  pinnedDomain,
  explicitAdapter = null,
  explicitRoute = null,
  reattestResult = { ok: true },
  ambientSignals = [],
}) {
  if (!pinnedDomain?.adapterId) {
    return { ok: false, code: "ADAPTER_MISMATCH", cliExit: 3, reason: "Ledger is missing pinnedDomain.adapterId" };
  }
  if (explicitAdapter && explicitAdapter !== pinnedDomain.adapterId) {
    return {
      ok: false,
      code: "ADAPTER_MISMATCH",
      cliExit: 3,
      reason: `Contradictory --adapter "${explicitAdapter}" on run pinned to "${pinnedDomain.adapterId}"`,
    };
  }
  if (explicitRoute && pinnedDomain.route && explicitRoute !== pinnedDomain.route) {
    return {
      ok: false,
      code: "ADAPTER_MISMATCH",
      cliExit: 3,
      reason: `Contradictory --route "${explicitRoute}" on run pinned to route "${pinnedDomain.route}"`,
    };
  }
  if (reattestResult && reattestResult.ok !== true) {
    return {
      ok: false,
      code: "ADAPTER_MISMATCH",
      cliExit: 3,
      reason: reattestResult.reason || "Pinned transport/session replay domain re-attestation failed",
    };
  }
  const warnings = [];
  if (Array.isArray(ambientSignals) && ambientSignals.length > 0) {
    warnings.push("ADE_OVERRIDE_CONFLICTS_WITH_SESSION");
  }
  return { ok: true, code: null, cliExit: 0, warnings };
}
