import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { withFileLock, writeFileAtomic } from "./refs.mjs";

function trustStorePath(configRoot) {
  return path.join(path.resolve(configRoot), "trust.json");
}

function trustLockPath(configRoot) {
  return path.join(path.resolve(configRoot), ".trust.lock");
}

function canonicalRealPath(p) {
  return fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p);
}

function readTrustStore(configRoot) {
  const file = trustStorePath(configRoot);
  if (!fs.existsSync(file)) return { schemaVersion: 2, entries: [] };
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  return { schemaVersion: 2, entries: Array.isArray(parsed.entries) ? parsed.entries : [] };
}

function buildTuple({ projectRoot, filePath, fileKind, adapterId, profile = null, repoRootCommitSha = null }) {
  const canonicalProjectPath = canonicalRealPath(projectRoot);
  const canonicalFile = canonicalRealPath(filePath);
  const relPath = path.relative(canonicalProjectPath, canonicalFile).replaceAll(path.sep, "/");
  return {
    canonicalProjectPath,
    repoRootCommitSha: repoRootCommitSha ?? null,
    fileKind,
    relPath,
    adapterId: adapterId ?? null,
    profile: profile ?? null,
  };
}

export function computeReviewDigest(tuple, rawBytes) {
  const fileSha = crypto.createHash("sha256").update(rawBytes).digest("hex");
  const canonical = JSON.stringify({ ...tuple, sha256: fileSha });
  return {
    sha256: fileSha,
    reviewDigest: `sha256:${crypto.createHash("sha256").update(canonical).digest("hex")}`,
  };
}

export function previewTrust({ configRoot, projectRoot, filePath, fileKind, adapterId, profile = null, repoRootCommitSha = null }) {
  if (!fs.existsSync(filePath)) {
    return { ok: false, code: "EXPLICIT_CONFIG_MISSING", cliExit: 3, reason: `Missing config file: ${filePath}` };
  }
  if (fs.lstatSync(filePath).isSymbolicLink()) {
    return { ok: false, code: "SYMLINK_COLLISION", cliExit: 4, reason: `Refused symlink config: ${filePath}` };
  }
  const rawBytes = fs.readFileSync(filePath);
  const tuple = buildTuple({ projectRoot, filePath, fileKind, adapterId, profile, repoRootCommitSha });
  const { sha256, reviewDigest } = computeReviewDigest(tuple, rawBytes);
  return {
    ok: false,
    status: "HUMAN_RESPONSE_REQUIRED",
    code: "HUMAN_RESPONSE_REQUIRED",
    cliExit: 12,
    tuple,
    sha256,
    reviewDigest,
    reviewedBytes: rawBytes.toString("utf8"),
    nextAction: `Confirm with: renacimiento setup trust --expect ${reviewDigest}`,
  };
}

export function commitTrust({
  configRoot,
  projectRoot,
  filePath,
  fileKind,
  adapterId,
  profile = null,
  repoRootCommitSha = null,
  expectReviewDigest,
}) {
  if (!expectReviewDigest) {
    return previewTrust({ configRoot, projectRoot, filePath, fileKind, adapterId, profile, repoRootCommitSha });
  }
  const targetLock = `${path.resolve(filePath)}.lock`;
  return withFileLock(
    trustLockPath(configRoot),
    () =>
      withFileLock(
        targetLock,
        () => {
          if (!fs.existsSync(filePath)) {
            return { ok: false, code: "CONFIG_CHANGED", cliExit: 3, reason: `Config deleted before trust commit: ${filePath}` };
          }
          if (fs.lstatSync(filePath).isSymbolicLink()) {
            return { ok: false, code: "SYMLINK_COLLISION", cliExit: 4, reason: `Refused symlink config: ${filePath}` };
          }
          const rawBytes = fs.readFileSync(filePath);
          const tuple = buildTuple({ projectRoot, filePath, fileKind, adapterId, profile, repoRootCommitSha });
          const { sha256, reviewDigest } = computeReviewDigest(tuple, rawBytes);
          if (reviewDigest !== expectReviewDigest) {
            return {
              ok: false,
              code: "CONFIG_CHANGED",
              cliExit: 3,
              reason: `File drifted since review: expected ${expectReviewDigest}, got ${reviewDigest}`,
            };
          }
          const store = readTrustStore(configRoot);
          const entry = { ...tuple, sha256, reviewDigest, trustedAt: new Date().toISOString() };
          const filtered = store.entries.filter(
            (e) =>
              !(
                e.canonicalProjectPath === tuple.canonicalProjectPath &&
                e.fileKind === tuple.fileKind &&
                e.relPath === tuple.relPath &&
                e.adapterId === tuple.adapterId &&
                e.profile === tuple.profile
              )
          );
          filtered.push(entry);
          writeFileAtomic(trustStorePath(configRoot), JSON.stringify({ schemaVersion: 2, entries: filtered }, null, 2) + "\n", {
            mode: 0o600,
          });
          return { ok: true, status: "TRUSTED", code: null, cliExit: 0, entry };
        },
        { code: "INSTALL_LOCKED" }
      ),
    { code: "INSTALL_LOCKED" }
  );
}

export function checkProjectTrust({
  configRoot,
  projectRoot,
  filePath,
  fileKind,
  adapterId,
  profile = null,
  repoRootCommitSha = null,
}) {
  if (!fs.existsSync(filePath)) {
    return { trusted: false, code: "EXPLICIT_CONFIG_MISSING", reason: `File not found: ${filePath}` };
  }
  if (fs.lstatSync(filePath).isSymbolicLink()) {
    return { trusted: false, code: "SYMLINK_COLLISION", reason: `Refused symlink: ${filePath}` };
  }
  const rawBytes = fs.readFileSync(filePath);
  const tuple = buildTuple({ projectRoot, filePath, fileKind, adapterId, profile, repoRootCommitSha });
  const { sha256, reviewDigest } = computeReviewDigest(tuple, rawBytes);
  const store = readTrustStore(configRoot);

  const match = store.entries.find(
    (e) =>
      e.canonicalProjectPath === tuple.canonicalProjectPath &&
      e.fileKind === tuple.fileKind &&
      e.relPath === tuple.relPath &&
      e.adapterId === tuple.adapterId &&
      e.profile === tuple.profile &&
      e.sha256 === sha256
  );

  if (!match) {
    return {
      trusted: false,
      code: "PROJECT_CONFIG_UNTRUSTED",
      sha256,
      reviewDigest,
      tuple,
      reason: `Project file ${tuple.relPath} is not trusted for ${tuple.canonicalProjectPath}`,
    };
  }
  return { trusted: true, code: null, sha256, reviewDigest, tuple };
}
