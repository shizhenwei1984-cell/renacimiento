import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { checkProjectTrust } from "./trust.mjs";

const VALID_BUDGETS = new Set(["large", "medium", "small"]);
const VALID_CARDINALITIES = new Set(["scalar", "seat_list", "preference_pool"]);
const VALID_BINDING_KINDS = new Set(["explicit", "provider_default", "inherit_parent"]);
const ALLOWED_TOP_KEYS = new Set(["schemaVersion", "adapterId", "profile", "projectIdentity", "budget", "roles"]);

const FORBIDDEN_AUTHORITY_KEYS = new Set([
  "trustoverride",
  "allowbypass",
  "permission",
  "permission_mode",
  "permissionmode",
  "permissionoverride",
  "dangerouslyskippermissions",
  "customendpoint",
  "credentials",
  "apikey",
  "api_key",
  "token",
  "secret",
  "untrustedproviders",
]);

const ALLOWED_ROLE_KEYS = {
  scalar: new Set(["cardinality", "binding", "budgetFixed"]),
  seat_list: new Set(["cardinality", "seats"]),
  preference_pool: new Set(["cardinality", "pool"]),
};
const ALLOWED_BINDING_KEYS = {
  explicit: new Set(["kind", "target", "model", "options"]),
  provider_default: new Set(["kind", "target", "options"]),
  inherit_parent: new Set(["kind"]),
};
const ALLOWED_TARGET_KEYS = new Set(["host", "peer", "providerInstance"]);

function findForbiddenAuthorityKey(node, trail = "") {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      const hit = findForbiddenAuthorityKey(node[i], `${trail}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  for (const [k, v] of Object.entries(node)) {
    const nextTrail = trail ? `${trail}.${k}` : k;
    if (FORBIDDEN_AUTHORITY_KEYS.has(k.toLowerCase())) {
      return nextTrail;
    }
    const hit = findForbiddenAuthorityKey(v, nextTrail);
    if (hit) return hit;
  }
  return null;
}

function validateTarget(target, label) {
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    return `${label}.target must be an object`;
  }
  for (const k of Object.keys(target)) {
    if (!ALLOWED_TARGET_KEYS.has(k)) return `${label}.target has unknown key "${k}"`;
  }
  if (typeof target.peer !== "string" || !target.peer) {
    return `${label}.target.peer is required`;
  }
  return null;
}

function validateBinding(binding, label) {
  if (!binding || typeof binding !== "object" || Array.isArray(binding)) {
    return `${label} must be an object`;
  }
  if (!VALID_BINDING_KINDS.has(binding.kind)) {
    return `${label}.kind "${binding.kind}" is invalid`;
  }
  const allowed = ALLOWED_BINDING_KEYS[binding.kind];
  for (const k of Object.keys(binding)) {
    if (!allowed.has(k)) {
      return `${label} has unknown key "${k}"`;
    }
  }
  if (binding.options !== undefined && (!binding.options || typeof binding.options !== "object" || Array.isArray(binding.options))) {
    return `${label}.options must be an object`;
  }
  if (binding.kind === "explicit") {
    const tErr = validateTarget(binding.target, label);
    if (tErr) return tErr;
    if (typeof binding.model !== "string" || !binding.model) {
      return `${label} explicit binding requires model`;
    }
  } else if (binding.kind === "provider_default") {
    const tErr = validateTarget(binding.target, label);
    if (tErr) return tErr;
  }
  return null;
}

export function validateRoleDocument(doc, expectedAdapterId) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return { ok: false, code: "INVALID_ROLE_CONFIG", error: "Role config must be a JSON object" };
  }

  // Deep recursive authority/trust-ceiling scan across the entire document tree (fixes B12)
  const forbiddenPath = findForbiddenAuthorityKey(doc);
  if (forbiddenPath) {
    return {
      ok: false,
      code: "TRUST_EXPANSION_FORBIDDEN",
      error: `Role config cannot set authority-expanding key at "${forbiddenPath}"`,
    };
  }

  for (const k of Object.keys(doc)) {
    if (!ALLOWED_TOP_KEYS.has(k)) {
      return { ok: false, code: "INVALID_ROLE_CONFIG", error: `Unknown top-level key "${k}"` };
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

  for (const [roleName, entry] of Object.entries(doc.roles)) {
    if (!entry || typeof entry !== "object" || !VALID_CARDINALITIES.has(entry.cardinality)) {
      return {
        ok: false,
        code: "INVALID_ROLE_CONFIG",
        error: `Role "${roleName}" has invalid cardinality "${entry?.cardinality}"`,
      };
    }
    const allowedRole = ALLOWED_ROLE_KEYS[entry.cardinality];
    for (const k of Object.keys(entry)) {
      if (!allowedRole.has(k)) {
        return { ok: false, code: "INVALID_ROLE_CONFIG", error: `Role "${roleName}" has unknown key "${k}"` };
      }
    }
    if (entry.cardinality === "scalar") {
      const err = validateBinding(entry.binding, `roles.${roleName}.binding`);
      if (err) return { ok: false, code: "INVALID_ROLE_CONFIG", error: err };
    } else if (entry.cardinality === "seat_list") {
      if (!Array.isArray(entry.seats)) {
        return { ok: false, code: "INVALID_ROLE_CONFIG", error: `roles.${roleName}.seats must be an array` };
      }
      for (let i = 0; i < entry.seats.length; i += 1) {
        const err = validateBinding(entry.seats[i], `roles.${roleName}.seats[${i}]`);
        if (err) return { ok: false, code: "INVALID_ROLE_CONFIG", error: err };
      }
    } else if (entry.cardinality === "preference_pool") {
      if (!Array.isArray(entry.pool)) {
        return { ok: false, code: "INVALID_ROLE_CONFIG", error: `roles.${roleName}.pool must be an array` };
      }
      for (let i = 0; i < entry.pool.length; i += 1) {
        const err = validateBinding(entry.pool[i], `roles.${roleName}.pool[${i}]`);
        if (err) return { ok: false, code: "INVALID_ROLE_CONFIG", error: err };
      }
    }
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
  const validation = validateRoleDocument(parsed, adapterId);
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
  configRoot = null,
  requireProjectTrust = false,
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
      const docRes = readWholeDoc(projectPath, adapter.id, "project");
      if (docRes.status !== "OK") return docRes;
      if (requireProjectTrust && configRoot) {
        const trust = checkProjectTrust({
          configRoot,
          projectRoot,
          filePath: projectPath,
          fileKind: "role_config",
          adapterId: adapter.id,
          profile,
        });
        if (!trust.trusted) {
          return {
            status: "BLOCKED",
            code: trust.code,
            error: trust.reason,
            path: projectPath,
            reviewDigest: trust.reviewDigest,
          };
        }
      }
      return docRes;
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
  if (!effort || !Array.isArray(ladder) || ladder.length === 0) return { effort, valid: true };
  const idx = ladder.indexOf(effort);
  if (idx === -1) return { effort, valid: false };
  const shift = budget === "large" ? 0 : budget === "medium" ? 1 : 2;
  const targetIdx = Math.max(0, idx - shift);
  return { effort: ladder[targetIdx], valid: true };
}

function applyBudgetToBinding(binding, budget, budgetFixed, advertisedCatalog, warnings) {
  const cloned = structuredClone(binding);
  if (cloned.kind !== "explicit") return { ok: true, binding: cloned };
  const peerInfo = advertisedCatalog?.[cloned.target?.peer];
  if (
    cloned.model &&
    peerInfo &&
    peerInfo.modelPolicy !== "opaque" &&
    Array.isArray(peerInfo.models) &&
    (peerInfo.modelPolicy === "advertised" || peerInfo.models.length > 0) &&
    !peerInfo.models.includes(cloned.model)
  ) {
    return {
      ok: false,
      code: "ROLE_OPTION_STALE",
      error: `Unadvertised model "${cloned.model}" for peer "${cloned.target?.peer}" (allowed: ${peerInfo.models.join(", ") || "none"})`,
    };
  }
  if (cloned.options?.effort) {
    if (Array.isArray(peerInfo?.effortLadder) && peerInfo.effortLadder.length > 0) {
      if (!peerInfo.effortLadder.includes(cloned.options.effort)) {
        return {
          ok: false,
          code: "ROLE_OPTION_STALE",
          error: `Unadvertised effort "${cloned.options.effort}" for peer "${cloned.target?.peer}" (allowed: ${peerInfo.effortLadder.join(", ")})`,
        };
      }
      if (!budgetFixed) {
        cloned.options.effort = scaleEffortOnce(cloned.options.effort, budget, peerInfo.effortLadder).effort;
      }
    } else if (!budgetFixed) {
      warnings.push("BUDGET_NOT_SCALED");
    }
  }
  return { ok: true, binding: cloned };
}

export function planRoleBindings({ config, advertisedCatalog = {}, parentVendor = null, requireCrossVendor = false }) {
  const docCheck = validateRoleDocument(config, config.adapterId);
  if (!docCheck.ok) {
    return { status: "BLOCKED", code: docCheck.code, error: docCheck.error };
  }

  const resolved = {};
  const warnings = [];

  for (const [roleName, entry] of Object.entries(config.roles ?? {})) {
    if (entry.cardinality === "scalar") {
      const scaled = applyBudgetToBinding(entry.binding, config.budget, Boolean(entry.budgetFixed), advertisedCatalog, warnings);
      if (!scaled.ok) return { status: "BLOCKED", code: scaled.code, error: scaled.error };
      const requested = scaled.binding;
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
      const seats = [];
      for (const seat of entry.seats ?? []) {
        const scaled = applyBudgetToBinding(seat, config.budget, false, advertisedCatalog, warnings);
        if (!scaled.ok) return { status: "BLOCKED", code: scaled.code, error: scaled.error };
        const requested = scaled.binding;
        const vendor =
          requested.kind === "inherit_parent"
            ? parentVendor
            : advertisedCatalog?.[requested.target?.peer]?.vendor ?? null;
        seats.push({ requested, effective: null, verifiedVendor: vendor });
      }
      resolved[roleName] = { cardinality: "seat_list", seats };
    } else if (entry.cardinality === "preference_pool") {
      let selected = null;
      let selectedVendor = null;
      for (const candidate of entry.pool ?? []) {
        if (candidate.kind === "inherit_parent") continue;
        const peerVendor = advertisedCatalog?.[candidate.target?.peer]?.vendor ?? null;
        if (!peerVendor) {
          warnings.push(`Role ${roleName}: candidate peer "${candidate.target?.peer}" has unverified vendor`);
          continue;
        }
        if (requireCrossVendor && !parentVendor) {
          warnings.push(`Role ${roleName}: cannot prove cross-vendor when parentVendor is unknown`);
          continue;
        }
        if (parentVendor && peerVendor === parentVendor) continue;
        const scaled = applyBudgetToBinding(candidate, config.budget, false, advertisedCatalog, warnings);
        if (!scaled.ok) return { status: "BLOCKED", code: scaled.code, error: scaled.error };
        selected = scaled.binding;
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

  return { status: "OK", budget: config.budget, resolved, warnings: [...new Set(warnings)] };
}
