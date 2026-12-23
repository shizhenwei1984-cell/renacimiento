import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const VALID_DIST_MODES = Object.freeze(
  new Set(["pointer_stub", "owned_tree", "native_plugin", "server_verified"])
);

const VALID_ID_RE = /^[a-z0-9_][a-z0-9_-]*$/;
const VALID_PREFIX_RE = /^$|^[a-z0-9][a-z0-9_-]*$/;
const VALID_ROUTE_RE = /^[a-z0-9][a-z0-9_-]*$/;
const VALID_ENV_KEY_RE = /^[A-Z0-9_]+$/;
const SECRET_ENV_KEY_RE = /(?:^|_)(?:TOKEN|KEY|SECRET|PASS|PASSWORD|AUTH|COOKIE|CREDENTIAL|PRIVATE)(?:$|_)/i;
const AMBIGUOUS_SINGLETON_TOOLS = new Set(["delegate_task", "send_message", "read_session"]);

const ALLOWED_TOP_KEYS = new Set([
  "schemaVersion",
  "id",
  "displayName",
  "version",
  "defaultPrefix",
  "driverEntry",
  "distributionMode",
  "allowUserDefaultRoles",
  "setupSkill",
  "docs",
  "detection",
  "hostProcessEnv",
  "harnessRoots",
  "extensions",
]);

function assertSafeContainedFile(adapterDir, relPath) {
  if (typeof relPath !== "string" || !relPath || path.isAbsolute(relPath)) {
    throw new Error(`Unsafe relative path "${relPath}"`);
  }
  const realAdapterDir = fs.realpathSync(adapterDir);
  const abs = path.resolve(realAdapterDir, relPath);
  const rel = path.relative(realAdapterDir, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path "${relPath}" escapes adapter directory`);
  }
  // Check every path component from adapterDir down to target for symlinks
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = realAdapterDir;
  for (const part of parts) {
    cur = path.join(cur, part);
    const lst = fs.lstatSync(cur);
    if (lst.isSymbolicLink()) {
      throw new Error(`Refused symlink inside adapter path: ${relPath}`);
    }
  }
  const finalReal = fs.realpathSync(abs);
  const finalRel = path.relative(realAdapterDir, finalReal);
  if (finalRel.startsWith("..") || path.isAbsolute(finalRel)) {
    throw new Error(`Resolved path "${relPath}" escapes adapter directory`);
  }
  return finalReal;
}

export function validateAdapterManifest(manifest, dirName) {
  const errors = [];
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return ["manifest must be an object"];
  }

  for (const k of Object.keys(manifest)) {
    if (!ALLOWED_TOP_KEYS.has(k)) {
      errors.push(`unknown top-level key "${k}"`);
    }
  }

  if (manifest.schemaVersion !== 2) errors.push("schemaVersion must be 2");
  if (typeof manifest.id !== "string" || !VALID_ID_RE.test(manifest.id)) {
    errors.push(`invalid id "${manifest.id}"`);
  }
  if (manifest.id !== dirName) {
    errors.push(`id "${manifest.id}" must match directory "${dirName}"`);
  }
  if (!manifest.displayName || typeof manifest.displayName !== "string") {
    errors.push("displayName is required");
  }
  if (!manifest.version || typeof manifest.version !== "string") {
    errors.push("version is required");
  }
  if (typeof manifest.defaultPrefix !== "string" || !VALID_PREFIX_RE.test(manifest.defaultPrefix)) {
    errors.push(`invalid defaultPrefix "${manifest.defaultPrefix}"`);
  }
  if (!manifest.driverEntry || typeof manifest.driverEntry !== "string") {
    errors.push("driverEntry is required");
  }
  if (!VALID_DIST_MODES.has(manifest.distributionMode)) {
    errors.push(`invalid distributionMode "${manifest.distributionMode}"`);
  }
  if (typeof manifest.allowUserDefaultRoles !== "boolean") {
    errors.push("allowUserDefaultRoles must be boolean");
  }
  if (!manifest.setupSkill || typeof manifest.setupSkill !== "string") {
    errors.push("setupSkill is required");
  }
  if (!manifest.docs?.dispatch || !manifest.docs?.roleConfig || !manifest.docs?.runtime) {
    errors.push("docs.{dispatch,roleConfig,runtime} are required");
  }

  // Declarative detection rules (v2 — zero executable detectEntry)
  if (!manifest.detection || typeof manifest.detection !== "object" || !Array.isArray(manifest.detection.rules)) {
    errors.push("detection.rules array is required");
  } else {
    const seenRoutes = new Set();
    for (let i = 0; i < manifest.detection.rules.length; i += 1) {
      const r = manifest.detection.rules[i];
      if (!r || typeof r !== "object") {
        errors.push(`detection.rules[${i}] must be an object`);
        continue;
      }
      if (typeof r.route !== "string" || !VALID_ROUTE_RE.test(r.route)) {
        errors.push(`detection.rules[${i}].route is invalid`);
      } else {
        const rk = `${r.route}:${r.tier}`;
        if (seenRoutes.has(rk)) {
          errors.push(`duplicate detection rule for ${rk}`);
        }
        seenRoutes.add(rk);
      }
      if (r.tier !== "session_mcp" && r.tier !== "session_env") {
        errors.push(`detection.rules[${i}].tier must be session_mcp or session_env`);
      }
      if (typeof r.autoBindAllowed !== "boolean") {
        errors.push(`detection.rules[${i}].autoBindAllowed must be boolean`);
      }
      if (r.envPresent !== undefined) {
        if (!Array.isArray(r.envPresent)) {
          errors.push(`detection.rules[${i}].envPresent must be an array`);
        } else {
          for (const envKey of r.envPresent) {
            if (typeof envKey !== "string" || !VALID_ENV_KEY_RE.test(envKey)) {
              errors.push(`detection.rules[${i}].envPresent contains invalid env key "${envKey}"`);
            } else if (SECRET_ENV_KEY_RE.test(envKey)) {
              errors.push(`detection.rules[${i}].envPresent forbids secret-like env key "${envKey}"`);
            }
          }
        }
      }
      if (r.mcpRequiredTools !== undefined) {
        if (!Array.isArray(r.mcpRequiredTools)) {
          errors.push(`detection.rules[${i}].mcpRequiredTools must be an array`);
        } else if (
          !r.mcpServer &&
          r.mcpRequiredTools.length === 1 &&
          AMBIGUOUS_SINGLETON_TOOLS.has(r.mcpRequiredTools[0])
        ) {
          errors.push(
            `detection.rules[${i}] cannot match bare ambiguous tool "${r.mcpRequiredTools[0]}" without mcpServer or multi-tool signature`
          );
        }
      }
    }
  }

  if (manifest.hostProcessEnv !== undefined) {
    if (!Array.isArray(manifest.hostProcessEnv)) {
      errors.push("hostProcessEnv must be an array");
    } else {
      for (const k of manifest.hostProcessEnv) {
        if (typeof k !== "string" || !VALID_ENV_KEY_RE.test(k)) {
          errors.push(`hostProcessEnv contains invalid key "${k}"`);
        }
      }
    }
  }

  if (manifest.harnessRoots !== undefined) {
    if (!Array.isArray(manifest.harnessRoots)) {
      errors.push("harnessRoots must be an array");
    } else {
      for (let i = 0; i < manifest.harnessRoots.length; i += 1) {
        const hr = manifest.harnessRoots[i];
        if (!hr || typeof hr.loaderId !== "string" || (hr.scope !== "user" && hr.scope !== "project") || !Array.isArray(hr.roots)) {
          errors.push(`harnessRoots[${i}] must have loaderId, scope (user|project), and roots[]`);
        }
      }
    }
  }

  return errors;
}

/**
 * Rejects overlapping auto-bind env or MCP signatures across distinct adapters.
 */
export function validateCrossAdapterDetection(manifests) {
  const errors = [];
  const envOwners = new Map();
  const mcpServerOwners = new Map();
  const mcpSigOwners = new Map();

  for (const manifest of manifests) {
    if (!manifest?.detection?.rules) continue;
    for (const rule of manifest.detection.rules) {
      if (rule.tier === "session_env" && Array.isArray(rule.envPresent)) {
        for (const key of rule.envPresent) {
          const prev = envOwners.get(key);
          if (prev && prev !== manifest.id) {
            errors.push(`overlapping session_env key "${key}" declared by both "${prev}" and "${manifest.id}"`);
          } else {
            envOwners.set(key, manifest.id);
          }
        }
      }
      if (rule.tier === "session_mcp") {
        if (rule.mcpServer) {
          const prev = mcpServerOwners.get(rule.mcpServer);
          if (prev && prev !== manifest.id) {
            errors.push(`overlapping mcpServer "${rule.mcpServer}" declared by both "${prev}" and "${manifest.id}"`);
          } else {
            mcpServerOwners.set(rule.mcpServer, manifest.id);
          }
        }
        if (Array.isArray(rule.mcpRequiredTools) && rule.mcpRequiredTools.length > 0) {
          const sig = `${rule.mcpServer ?? "*"}::${[...rule.mcpRequiredTools].sort().join("+")}`;
          const prev = mcpSigOwners.get(sig);
          if (prev && prev !== manifest.id) {
            errors.push(`overlapping mcp signature "${sig}" declared by both "${prev}" and "${manifest.id}"`);
          } else {
            mcpSigOwners.set(sig, manifest.id);
          }
        }
      }
    }
  }

  return errors;
}

/**
 * Pure JSON-only discovery of all adapters/<dir>/adapter.json manifests (zero JS imports).
 * Broken manifests are collected in `errors` without throwing across healthy siblings (B14).
 */
export function discoverManifests(repoRoot, { includeFixtures = true } = {}) {
  const adaptersRoot = path.join(repoRoot, "adapters");
  const manifests = new Map();
  const errors = new Map();
  if (!fs.existsSync(adaptersRoot)) return { manifests, errors };

  const entries = fs
    .readdirSync(adaptersRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (!includeFixtures && entry.name.startsWith("_")) continue;
    const dir = path.join(adaptersRoot, entry.name);
    const manifestPath = path.join(dir, "adapter.json");
    if (!fs.existsSync(manifestPath)) continue;

    try {
      const lst = fs.lstatSync(manifestPath);
      if (lst.isSymbolicLink()) {
        errors.set(entry.name, [`Refused symlink manifest: ${manifestPath}`]);
        continue;
      }
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const errs = validateAdapterManifest(manifest, entry.name);
      if (errs.length > 0) {
        errors.set(entry.name, errs);
        continue;
      }
      manifests.set(manifest.id, { id: manifest.id, dir, manifestPath, manifest });
    } catch (err) {
      errors.set(entry.name, [err.message]);
    }
  }

  return { manifests, errors };
}

/**
 * Lazily loads ONLY the single selected adapter after containment + no-symlink verification (fixes B14).
 */
export async function loadAdapter(repoRoot, adapterId, ctx = {}) {
  const { manifests, errors } = discoverManifests(repoRoot, { includeFixtures: true });
  if (errors.has(adapterId)) {
    throw new Error(`Invalid adapter manifest for "${adapterId}": ${errors.get(adapterId).join("; ")}`);
  }
  const entry = manifests.get(adapterId);
  if (!entry) {
    const err = new Error(`Adapter "${adapterId}" not found`);
    err.code = "ADAPTER_NOT_FOUND";
    throw err;
  }

  const driverPath = assertSafeContainedFile(entry.dir, entry.manifest.driverEntry);
  // If running from an installed bundle (including via symlink alias outside bundles/), verify integrity BEFORE import (C04/R2-11)
  const absRoot = path.resolve(repoRoot);
  const realRoot = fs.existsSync(absRoot) ? fs.realpathSync(absRoot) : absRoot;
  const looksLikeBundleDir =
    path.basename(path.dirname(absRoot)) === "bundles" ||
    path.basename(path.dirname(realRoot)) === "bundles" ||
    ctx.requireBundleManifest === true;
  const bundleManifestPath = path.join(realRoot, "bundle-manifest.json");
  if (looksLikeBundleDir && !fs.existsSync(bundleManifestPath)) {
    const err = new Error(`Installed bundle missing bundle-manifest.json at ${realRoot}`);
    err.code = "USER_EDITED_TARGET";
    throw err;
  }
  if (fs.existsSync(bundleManifestPath)) {
    const bm = JSON.parse(fs.readFileSync(bundleManifestPath, "utf8"));
    const relDriver = path.relative(realRoot, driverPath).replaceAll(path.sep, "/");
    const expected = bm.entries?.[relDriver];
    const actualSha = crypto.createHash("sha256").update(fs.readFileSync(driverPath)).digest("hex");
    if (!expected || expected.sha256 !== actualSha) {
      const err = new Error(`Refused tampered bundle driver "${relDriver}" (digest mismatch)`);
      err.code = "USER_EDITED_TARGET";
      throw err;
    }
  }
  const mod = await import(pathToFileURL(driverPath).href);
  const driver =
    typeof mod.createDriver === "function"
      ? mod.createDriver({ repoRoot, adapterDir: entry.dir, manifest: entry.manifest, ...ctx })
      : mod.driver;
  if (!driver || driver.id !== entry.manifest.id) {
    throw new Error(`Driver at ${driverPath} must export driver/createDriver with id="${entry.manifest.id}"`);
  }

  return {
    id: entry.manifest.id,
    dir: entry.dir,
    manifest: entry.manifest,
    driver,
  };
}

/**
 * Convenience loader for full verification/tests; throws if any manifest or driver is invalid.
 */
export async function discoverAdapters(repoRoot, { includeFixtures = true } = {}) {
  const { manifests, errors } = discoverManifests(repoRoot, { includeFixtures });
  if (errors.size > 0) {
    const first = [...errors.entries()][0];
    throw new Error(`Invalid adapter manifest "${first[0]}": ${first[1].join("; ")}`);
  }
  const result = new Map();
  for (const id of manifests.keys()) {
    result.set(id, await loadAdapter(repoRoot, id));
  }
  return result;
}
