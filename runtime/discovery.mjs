import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const VALID_DIST_MODES = new Set([
  "pointer_stub",
  "owned_tree",
  "native_plugin",
  "server_registered",
]);

export function validateAdapterManifest(manifest, dirName) {
  const errors = [];
  if (!manifest || typeof manifest !== "object") {
    return ["manifest must be an object"];
  }
  if (manifest.schemaVersion !== 1) errors.push("schemaVersion must be 1");
  if (manifest.id !== dirName) errors.push(`id "${manifest.id}" must match directory "${dirName}"`);
  if (!manifest.displayName) errors.push("displayName is required");
  if (!manifest.version) errors.push("version is required");
  if (typeof manifest.defaultPrefix !== "string") errors.push("defaultPrefix must be a string");
  if (!manifest.driverEntry) errors.push("driverEntry is required");
  if (!VALID_DIST_MODES.has(manifest.distributionMode)) {
    errors.push(`invalid distributionMode "${manifest.distributionMode}"`);
  }
  if (typeof manifest.allowUserDefaultRoles !== "boolean") {
    errors.push("allowUserDefaultRoles must be boolean");
  }
  if (!manifest.setupSkill) errors.push("setupSkill is required");
  if (!manifest.docs?.dispatch || !manifest.docs?.roleConfig || !manifest.docs?.runtime) {
    errors.push("docs.{dispatch,roleConfig,runtime} are required");
  }
  return errors;
}

/**
 * Dynamically discovers every adapter under adapters/<dir>/adapter.json (no central switch).
 */
export async function discoverAdapters(repoRoot) {
  const adaptersRoot = path.join(repoRoot, "adapters");
  const result = new Map();
  if (!fs.existsSync(adaptersRoot)) return result;

  const entries = fs
    .readdirSync(adaptersRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const dir = path.join(adaptersRoot, entry.name);
    const manifestPath = path.join(dir, "adapter.json");
    if (!fs.existsSync(manifestPath)) continue;

    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const errors = validateAdapterManifest(manifest, entry.name);
    if (errors.length > 0) {
      throw new Error(`Invalid adapter manifest at ${manifestPath}: ${errors.join("; ")}`);
    }

    const driverPath = path.resolve(dir, manifest.driverEntry);
    const mod = await import(pathToFileURL(driverPath).href);
    const driver = typeof mod.createDriver === "function" ? mod.createDriver({ repoRoot, adapterDir: dir, manifest }) : mod.driver;
    if (!driver || driver.id !== manifest.id) {
      throw new Error(`Driver at ${driverPath} must export driver/createDriver with id="${manifest.id}"`);
    }

    result.set(manifest.id, {
      id: manifest.id,
      dir,
      manifest,
      driver,
    });
  }

  return result;
}
