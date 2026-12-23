import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const CORE_OWNED_KEYS = new Set([
  "durableStorePermitted",
  "readOnlyAuditGuard",
  "crossVendorAvailable",
  "candidateVisibleSkills",
]);

/**
 * Measures durable storage writability with a real write + fsync + rename + unlink probe.
 */
export function measureDurableStore(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    const probeTmp = path.join(dirPath, `.rn-probe-${process.pid}-${Date.now()}.tmp`);
    const probeDst = path.join(dirPath, `.rn-probe-${process.pid}-${Date.now()}.ok`);
    const fd = fs.openSync(probeTmp, "w");
    try {
      fs.writeSync(fd, "ok\n");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(probeTmp, probeDst);
    fs.unlinkSync(probeDst);
    return { durableStorePermitted: true, source: "core_fsync_probe" };
  } catch (err) {
    return { durableStorePermitted: false, source: `core_fsync_probe_failed:${err.code ?? err.message}` };
  }
}

/**
 * Verifies shared/readonly_guard.py is present and runnable on this host.
 */
export function measureReadOnlyAuditGuard(repoRoot) {
  const guardPath = path.join(repoRoot, "shared", "readonly_guard.py");
  if (!fs.existsSync(guardPath)) {
    return { readOnlyAuditGuard: false, source: "missing_readonly_guard" };
  }
  const res = spawnSync("python3", [guardPath, "--help"], { encoding: "utf8" });
  return {
    readOnlyAuditGuard: res.status === 0,
    source: res.status === 0 ? "core_readonly_guard_probe" : "readonly_guard_probe_failed",
  };
}

/**
 * Computes verified cross-vendor independence. Fails closed whenever parentVendor is null/unknown.
 */
export function measureCrossVendor(parentVendor, candidateVendors = []) {
  if (!parentVendor || typeof parentVendor !== "string" || parentVendor === "unknown") {
    return { crossVendorAvailable: false, source: "parent_vendor_unknown" };
  }
  const normalizedParent = parentVendor.trim().toLowerCase();
  const distinct = candidateVendors
    .filter((v) => typeof v === "string" && v.trim() !== "" && v.trim().toLowerCase() !== "unknown")
    .map((v) => v.trim().toLowerCase())
    .filter((v) => v !== normalizedParent);
  return {
    crossVendorAvailable: distinct.length > 0,
    source: distinct.length > 0 ? "core_vendor_comparison" : "no_distinct_vendor",
  };
}

function normalizeFlag(val) {
  if (val && typeof val === "object" && "value" in val) {
    return val.value === true;
  }
  return val === true;
}

/**
 * Composes core-measured facts and driver-reported host facts.
 * - Host drivers can NEVER override core-owned keys.
 * - Any "unknown" or non-true value maps strictly to false.
 */
export function composeEvidence({ core = {}, host = {} }) {
  const out = {};

  for (const [k, v] of Object.entries(host)) {
    if (CORE_OWNED_KEYS.has(k)) continue; // Core-owned facts cannot be forged by drivers
    out[k] = typeof v === "boolean" || (v && typeof v === "object" && "value" in v) || v === "unknown"
      ? normalizeFlag(v)
      : v;
  }

  for (const [k, v] of Object.entries(core)) {
    if (k === "candidateVisibleSkills") {
      out[k] = Array.isArray(v) ? [...v] : null;
    } else {
      out[k] = normalizeFlag(v);
    }
  }

  return out;
}
