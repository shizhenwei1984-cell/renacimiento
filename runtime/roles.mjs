import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const VALID_BUDGETS = new Set(["large", "medium", "small"]);
const FORBIDDEN_PROJECT_TRUST_KEYS = new Set([
  "trustOverride",
  "allowBypass",
  "permissionOverride",
  "untrustedProviders",
]);

function validateRoleDocument(doc, expectedAdapterId, isProjectScoped) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, code: "INVALID_ROLE_CONFIG", error: "Role config must be a JSON object" };
  }
  if (isProjectScoped) {
    for (const key of Object.keys(doc)) {
      if (FORBIDDEN_PROJECT_TRUST_KEYS.has(key)) {
        return {
          ok: false,
          code: "TRUST_EXPANSION_FORBIDDEN",
          error: `Project role config cannot set trust-expanding field "${key}"`,
        };
      }
    }
  }
  if (doc.schemaVersion !== 1) {
    return { ok: false, code: "INVALID_ROLE_CONFIG", error: "schemaVersion must be 1" };
  }
  if (doc.adapterId !== expectedAdapterId) {
    return {
      ok: false,
      code: "INVALID_ROLE_CONFIG",
      error: `adapterId mismatch: expected "${expectedAdapterId}", got "${doc.adapterId}"`,
    };
  }
  if (!VALID_BUDGETS.has(doc.budget)) {
    return { ok: false, code: "INVALID_ROLE_CONFIG", error: `Invalid budget: "${doc.budget}"` };
  }
  if (!doc.roles || typeof doc.roles !== "object" || Array.isArray(doc.roles)) {
    return { ok: false, code: "INVALID_ROLE_CONFIG", error: "roles must be an object" };
  }
  return { ok: true };
}

function readWholeDoc(filePath, adapterId, scope) {
  let rawText;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    return { status: "BLOCKED", code: "INVALID_ROLE_CONFIG", error: err.message, path: filePath };
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    return { status: "BLOCKED", code: "INVALID_ROLE_CONFIG", error: `Malformed JSON: ${err.message}`, path: filePath };
  }
  const validation = validateRoleDocument(parsed, adapterId, scope === "project");
  if (!validation.ok) {
    return { status: "BLOCKED", code: validation.code, error: validation.error, path: filePath };
  }
  const configSha256 = crypto.createHash("sha256").update(rawText, "utf8").digest("hex");
  return {
    status: "OK",
    scope,
    path: filePath,
    configSha256,
    config: parsed,
  };
}

/**
 * Whole-document precedence: explicit > trusted project > allowed user default.
 * Never partial-merges invalid JSON into defaults.
 */
export function resolveRoleConfig({
  adapter,
  explicitPath = null,
  projectRoot = null,
  userConfigDir = null,
  profile = null,
}) {
  const suffix = profile ? `${adapter.id}.${profile}` : adapter.id;

  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      return { status: "BLOCKED", code: "EXPLICIT_CONFIG_MISSING", error: `Missing explicit config: ${explicitPath}` };
    }
    return readWholeDoc(explicitPath, adapter.id, "explicit");
  }

  if (projectRoot) {
    const projectPath = path.join(projectRoot, ".renacimiento", `roles.${suffix}.json`);
    if (fs.existsSync(projectPath)) {
      return readWholeDoc(projectPath, adapter.id, "project");
    }
  }

  if (adapter.allowUserDefaultRoles === true && userConfigDir) {
    const userPath = path.join(userConfigDir, `roles.${suffix}.json`);
    if (fs.existsSync(userPath)) {
      return readWholeDoc(userPath, adapter.id, "user_default");
    }
  }

  return { status: "ABSENT", scope: "none", config: null };
}

function scaleEffortOnce(effort, budget, ladder) {
  if (!effort || !Array.isArray(ladder) || ladder.length === 0) return effort;
  const idx = ladder.indexOf(effort);
  if (idx === -1) return effort;
  const shift = budget === "large" ? 0 : budget === "medium" ? 1 : 2;
  const targetIdx = Math.max(0, idx - shift);
  return ladder[targetIdx];
}

function applyBudgetToBinding(binding, budget, budgetFixed, advertisedCatalog) {
  const cloned = structuredClone(binding);
  if (budgetFixed || cloned.kind !== "explicit") return cloned;
  const peerInfo = advertisedCatalog?.[cloned.target?.peer];
  if (cloned.options?.effort && peerInfo?.effortLadder) {
    cloned.options.effort = scaleEffortOnce(cloned.options.effort, budget, peerInfo.effortLadder);
  }
  return cloned;
}

export function planRoleBindings({ config, advertisedCatalog = {}, parentVendor = null }) {
  const resolved = {};
  const warnings = [];

  for (const [roleName, entry] of Object.entries(config.roles ?? {})) {
    if (entry.cardinality === "scalar") {
      const requested = applyBudgetToBinding(entry.binding, config.budget, Boolean(entry.budgetFixed), advertisedCatalog);
      const vendor =
        requested.kind === "inherit_parent"
          ? parentVendor
          : advertisedCatalog?.[requested.target?.peer]?.vendor ?? null;
      resolved[roleName] = {
        cardinality: "scalar",
        requested,
        effective: null,
        verifiedVendor: vendor,
      };
    } else if (entry.cardinality === "seat_list") {
      const seats = (entry.seats ?? []).map((seat) => {
        const requested = applyBudgetToBinding(seat, config.budget, false, advertisedCatalog);
        const vendor =
          requested.kind === "inherit_parent"
            ? parentVendor
            : advertisedCatalog?.[requested.target?.peer]?.vendor ?? null;
        return { requested, effective: null, verifiedVendor: vendor };
      });
      resolved[roleName] = { cardinality: "seat_list", seats };
    } else if (entry.cardinality === "preference_pool") {
      let selected = null;
      let selectedVendor = null;
      for (const candidate of entry.pool ?? []) {
        if (candidate.kind === "inherit_parent") continue; // never eligible for cross-vendor judge
        const peerVendor = advertisedCatalog?.[candidate.target?.peer]?.vendor ?? null;
        if (!peerVendor) {
          warnings.push(`Role ${roleName}: candidate peer "${candidate.target?.peer}" has unverified vendor`);
          continue;
        }
        if (parentVendor && peerVendor === parentVendor) continue;
        selected = applyBudgetToBinding(candidate, config.budget, false, advertisedCatalog);
        selectedVendor = peerVendor;
        break;
      }
      resolved[roleName] = {
        cardinality: "preference_pool",
        selected,
        effective: null,
        verifiedVendor: selectedVendor,
      };
    }
  }

  return { status: "OK", budget: config.budget, resolved, warnings };
}
