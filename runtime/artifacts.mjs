import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB

function isContainedNoSymlink(rootDir, targetPath) {
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(targetPath);
  const realRoot = fs.realpathSync(absRoot);
  // Compute lexical relation against either absRoot or realRoot (handles macOS /var -> /private/var)
  let rel = path.relative(absRoot, absTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    rel = path.relative(realRoot, absTarget);
  }
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;

  const parts = rel.split(path.sep).filter(Boolean);
  let cur = realRoot;
  for (const part of parts) {
    cur = path.join(cur, part);
    if (!fs.existsSync(cur)) return false;
    if (fs.lstatSync(cur).isSymbolicLink()) return false;
  }
  const finalReal = fs.realpathSync(cur);
  const finalRel = path.relative(realRoot, finalReal);
  return !finalRel.startsWith("..") && !path.isAbsolute(finalRel);
}

/**
 * Validates a reported artifact against provenance, root containment, size, and SHA-256.
 * Never applies patches or promotes branches.
 */
export function validateArtifactAdmission({
  runId,
  seatId,
  attemptId,
  admittedTaskId,
  approvedRoots = [],
  artifact,
  maxBytes = DEFAULT_MAX_BYTES,
}) {
  if (!artifact || typeof artifact !== "object") {
    return { ok: false, code: "ARTIFACT_UNVERIFIED", reason: "artifact payload missing" };
  }
  if (artifact.seatId !== seatId || artifact.attemptId !== attemptId) {
    return {
      ok: false,
      code: "ARTIFACT_UNVERIFIED",
      reason: `provenance mismatch: expected (${seatId}, attempt ${attemptId}), got (${artifact.seatId}, attempt ${artifact.attemptId})`,
    };
  }
  if (admittedTaskId && artifact.taskId !== admittedTaskId) {
    return {
      ok: false,
      code: "ARTIFACT_UNVERIFIED",
      reason: `taskId provenance mismatch: expected ${admittedTaskId}, got ${artifact.taskId}`,
    };
  }
  if (artifact.runId && runId && artifact.runId !== runId) {
    return {
      ok: false,
      code: "ARTIFACT_UNVERIFIED",
      reason: `runId provenance mismatch: expected ${runId}, got ${artifact.runId}`,
    };
  }

  // Native artifact (e.g. Octopus read_delegated_artifact) verified by explicit SHA-256
  if (artifact.kind === "native_delegated") {
    if (typeof artifact.content !== "string" && !Buffer.isBuffer(artifact.content)) {
      return { ok: false, code: "ARTIFACT_UNVERIFIED", reason: "native artifact content missing" };
    }
    const buf = Buffer.isBuffer(artifact.content) ? artifact.content : Buffer.from(artifact.content, "utf8");
    if (buf.length > maxBytes) {
      return { ok: false, code: "ARTIFACT_UNVERIFIED", reason: `artifact exceeds maxBytes (${buf.length} > ${maxBytes})` };
    }
    const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
    if (artifact.sha256 && actualSha !== artifact.sha256) {
      return { ok: false, code: "ARTIFACT_UNVERIFIED", reason: `SHA-256 mismatch: expected ${artifact.sha256}, got ${actualSha}` };
    }
    return { ok: true, code: null, sha256: actualSha, bytes: buf.length };
  }

  // Local file artifact: must reside inside an approved root without symlink escape
  if (typeof artifact.path !== "string" || !artifact.path) {
    return { ok: false, code: "ARTIFACT_UNVERIFIED", reason: "artifact path missing" };
  }
  const contained = approvedRoots.some((root) => fs.existsSync(root) && isContainedNoSymlink(root, artifact.path));
  if (!contained) {
    return {
      ok: false,
      code: "ARTIFACT_UNVERIFIED",
      reason: `artifact path "${artifact.path}" is outside approved roots or traverses a symlink`,
    };
  }

  const st = fs.statSync(artifact.path);
  if (!st.isFile()) {
    return { ok: false, code: "ARTIFACT_UNVERIFIED", reason: `artifact path is not a regular file: ${artifact.path}` };
  }
  if (st.size > maxBytes) {
    return { ok: false, code: "ARTIFACT_UNVERIFIED", reason: `artifact exceeds maxBytes (${st.size} > ${maxBytes})` };
  }

  const actualSha = crypto.createHash("sha256").update(fs.readFileSync(artifact.path)).digest("hex");
  if (artifact.sha256 && actualSha !== artifact.sha256) {
    return {
      ok: false,
      code: "ARTIFACT_UNVERIFIED",
      reason: `SHA-256 mismatch: expected ${artifact.sha256}, got ${actualSha}`,
    };
  }

  return { ok: true, code: null, sha256: actualSha, bytes: st.size };
}
