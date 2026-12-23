import fs from "node:fs";
import path from "node:path";

function canonicalizePath(p) {
  const abs = path.resolve(p);
  if (fs.existsSync(abs)) {
    try {
      return fs.realpathSync(abs);
    } catch {
      return abs;
    }
  }
  let cur = abs;
  const suffix = [];
  while (!fs.existsSync(cur) && path.dirname(cur) !== cur) {
    suffix.unshift(path.basename(cur));
    cur = path.dirname(cur);
  }
  try {
    return path.join(fs.realpathSync(cur), ...suffix);
  } catch {
    return abs;
  }
}

function isSameOrInsideDir(parent, child) {
  const realParent = canonicalizePath(parent);
  const realChild = canonicalizePath(child);
  const rel = path.relative(realParent, realChild);
  const escapes = rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
  return rel === "" || !escapes;
}

export function loadOperationsContract(repoRoot) {
  const filePath = path.join(repoRoot, "contracts", "operations.json");
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (raw.schemaVersion !== 1 || !raw.operations || typeof raw.operations !== "object") {
    throw new Error("Invalid contracts/operations.json");
  }
  return raw;
}

function isTrue(val) {
  return val === true;
}

export function evaluateOperationGate(contract, operationId, evidence = {}) {
  if (
    !contract?.operations ||
    typeof operationId !== "string" ||
    !Object.hasOwn(contract.operations, operationId)
  ) {
    return {
      allowed: false,
      status: "BLOCKED",
      code: "GATE_UNSATISFIED",
      reasons: [`Unknown operationId: ${String(operationId)}`],
      disclosures: [],
    };
  }

  const spec = contract.operations[operationId];
  const reasons = [];
  const disclosures = [];
  let primaryCode = "GATE_UNSATISFIED";

  // 0. Session ownership verification (must be proven true; unknown blocks)
  if (!isTrue(evidence.sessionOwnershipProven)) {
    primaryCode = "HOST_SESSION_UNOWNED";
    reasons.push(`Operation ${operationId} requires live sessionOwnershipProven=true`);
  }

  // 1. Durable storage check for resumable / parallel_fanout lifecycles
  if (
    (spec.lifecycle === "resumable_ledger" || spec.lifecycle === "parallel_fanout") &&
    !isTrue(evidence.durableStorePermitted)
  ) {
    primaryCode = "DURABLE_STORE_UNAVAILABLE";
    reasons.push(`Operation ${operationId} requires durable ledger storage (lifecycle=${spec.lifecycle})`);
  }

  // 2. Authority enforcement: preventive read-only, audited read-only, write_isolated, write_shared
  if (spec.authority === "read_only_enforced") {
    if (!isTrue(evidence.readOnlyPreventive)) {
      primaryCode = "READ_ONLY_UNPROVEN";
      reasons.push(
        `Operation ${operationId} requires preventive read_only_enforced before work release (audit-only guard is insufficient)`
      );
    }
  } else if (spec.authority === "read_only_audited") {
    if (!isTrue(evidence.readOnlyPreventive) && !isTrue(evidence.readOnlyAuditGuard)) {
      reasons.push(`Operation ${operationId} requires preventive read-only or verified audit guard`);
    }
  } else if (spec.authority === "write_isolated") {
    if (!isTrue(evidence.writeIsolatedSupported)) {
      reasons.push(`Operation ${operationId} requires verified write_isolated authority support`);
    }
  } else if (spec.authority === "write_shared") {
    if (!isTrue(evidence.writeSharedSupported)) {
      reasons.push(`Operation ${operationId} requires verified write_shared authority support`);
    }
  }

  // 3. Placement vs preventive confinement (strictly distinguished)
  if (spec.placement === "independent_confined" || spec.placement === "blinded_sanitized") {
    if (!isTrue(evidence.isolationEnforced)) {
      primaryCode = "CONFINEMENT_UNPROVEN";
      reasons.push(
        `Operation ${operationId} requires preventive confinement (isolation_enforced=true); materialized placement alone is insufficient`
      );
    }
  } else if (spec.placement === "independent_placed") {
    if (!isTrue(evidence.isolationEnforced) && !isTrue(evidence.snapshotMaterialized)) {
      primaryCode = "PLACEMENT_UNVERIFIED";
      reasons.push(`Operation ${operationId} requires verified independent placement`);
    }
  }

  if (spec.placement === "blinded_sanitized") {
    if (!isTrue(evidence.canSuppressBlindedMetadata)) {
      primaryCode = "BLINDING_TRANSPORT_LEAK";
      reasons.push(`Operation ${operationId} requires transport able to suppress revealing metadata for blinded candidates`);
    }
    if (!isTrue(evidence.skillSuppressionProven)) {
      primaryCode = "BLINDING_TRANSPORT_LEAK";
      reasons.push(`Operation ${operationId} requires skillSuppressionProven=true across all candidate loader roots`);
    }
    if (!Array.isArray(evidence.candidateVisibleSkills)) {
      primaryCode = "BLINDING_TRANSPORT_LEAK";
      reasons.push(`Operation ${operationId} requires measured candidateVisibleSkills inventory`);
    }
  }

  // 4. Source transfer requirement
  if (spec.sourceTransfer === "clean_head" && !isTrue(evidence.sourceTransferCleanHead)) {
    reasons.push(`Operation ${operationId} requires verified clean_head source transfer`);
  } else if (spec.sourceTransfer === "dirty_working_tree_verified" && !isTrue(evidence.sourceTransferDirtyVerified)) {
    primaryCode = "DIRTY_TRANSFER_UNSUPPORTED";
    reasons.push(`Operation ${operationId} requires verified dirty_working_tree source transfer`);
  }

  // 5. Artifact return requirement
  if (spec.artifactReturn === "file_artifacts" && !isTrue(evidence.artifactReturnFiles)) {
    reasons.push(`Operation ${operationId} requires verified file_artifacts return`);
  } else if (spec.artifactReturn === "git_branch_patch" && !isTrue(evidence.artifactReturnGitPatch)) {
    reasons.push(`Operation ${operationId} requires verified git_branch_patch return`);
  }

  // 6. Fresh context requirement
  if (spec.freshContext === "required" && !isTrue(evidence.freshContextSupported)) {
    reasons.push(`Operation ${operationId} requires verified freshContext support`);
  }

  // 7. Interactive / wake / scheduler capabilities (when explicitly declared required)
  if (spec.questionUi === "required" && !isTrue(evidence.questionUiSupported)) {
    reasons.push(`Operation ${operationId} requires questionUi support`);
  }
  if (spec.approvalGate === "required" && !isTrue(evidence.approvalGateSupported)) {
    reasons.push(`Operation ${operationId} requires approvalGate support`);
  }
  if (spec.eventWake === "required" && !isTrue(evidence.eventWakeSupported)) {
    reasons.push(`Operation ${operationId} requires eventWake support`);
  }
  if (spec.periodicScheduler === "required" && !isTrue(evidence.periodicSchedulerSupported)) {
    reasons.push(`Operation ${operationId} requires periodicScheduler support`);
  }

  // 8. Transcripts requirement
  if (spec.transcripts === "raw_file_open_audit") {
    if (!isTrue(evidence.rawFileOpenTranscript)) {
      reasons.push(`Operation ${operationId} requires raw file-open transcript audit evidence`);
    }
  } else if (spec.transcripts === "scoped_transcript_or_qualified_fallback") {
    if (!isTrue(evidence.rawFileOpenTranscript) && !isTrue(evidence.scopedTranscriptSummary)) {
      if (spec.fallback?.transcripts) {
        disclosures.push(`transcripts fallback: ${spec.fallback.transcripts}`);
      } else {
        reasons.push(`Operation ${operationId} requires scoped transcript evidence`);
      }
    }
  }

  // 9. Vendor independence requirement
  if (spec.vendorIndependence === "required") {
    if (!isTrue(evidence.crossVendorAvailable)) {
      reasons.push(`Operation ${operationId} requires verified cross-vendor independence`);
    }
  } else if (spec.vendorIndependence === "preferred_disclose_skip") {
    if (!isTrue(evidence.crossVendorAvailable)) {
      disclosures.push(
        `vendorIndependence fallback: ${spec.fallback?.vendorIndependence ?? "disclose_single_vendor"}`
      );
    }
  }

  if (reasons.length > 0) {
    return { allowed: false, status: "BLOCKED", code: primaryCode, reasons, disclosures };
  }
  return { allowed: true, status: "OK", code: null, reasons: [], disclosures };
}

export function verifySourceReceipt(expected, receipt) {
  const errors = [];
  if (!receipt || typeof receipt !== "object") {
    return { ok: false, code: "SOURCE_DIGEST_MISMATCH", errors: ["missing source receipt"] };
  }
  if (expected.gitRoot && receipt.gitRoot !== expected.gitRoot) {
    errors.push(`gitRoot mismatch: expected ${expected.gitRoot}, got ${receipt.gitRoot}`);
  }
  if (expected.headSha && receipt.headSha !== expected.headSha) {
    errors.push(`headSha mismatch: expected ${expected.headSha}, got ${receipt.headSha}`);
  }
  if (expected.scope && receipt.scope !== expected.scope) {
    errors.push(`scope mismatch: expected ${expected.scope}, got ${receipt.scope}`);
  }
  if (expected.sourceDigest && receipt.sourceDigest !== expected.sourceDigest) {
    errors.push(`sourceDigest mismatch: expected ${expected.sourceDigest}, got ${receipt.sourceDigest}`);
  }
  if (expected.snapshotId && receipt.snapshotId !== expected.snapshotId) {
    errors.push(`snapshotId mismatch: expected ${expected.snapshotId}, got ${receipt.snapshotId}`);
  }
  return errors.length === 0
    ? { ok: true, code: null, errors: [] }
    : { ok: false, code: "SOURCE_DIGEST_MISMATCH", errors };
}

export function verifyAdmission(requested, receipt) {
  const errors = [];
  if (!receipt || typeof receipt !== "object") {
    return { ok: false, code: "ADMISSION_MISMATCH", errors: ["missing admission receipt"] };
  }
  if (requested.freshSeat && receipt.deduplicated === true) {
    errors.push("deduplicated=true is forbidden on a fresh seat");
  }
  if (requested.authority && receipt.effectiveAuthority !== requested.authority) {
    errors.push(`authority mismatch: requested ${requested.authority}, got ${receipt.effectiveAuthority}`);
  }
  if (requested.confinementRequired && receipt.isolationEnforced !== true) {
    errors.push("required preventive confinement not attested in receipt (isolationEnforced !== true)");
  }
  if (requested.independentPlacement && requested.callerRoot) {
    if (typeof receipt.workingDirectory !== "string" || !receipt.workingDirectory.trim()) {
      errors.push("independent placement requires a verified non-empty workingDirectory in receipt");
    } else if (isSameOrInsideDir(requested.callerRoot, receipt.workingDirectory)) {
      errors.push(`independent placement landed on or inside callerRoot (${requested.callerRoot} vs ${receipt.workingDirectory})`);
    }
  }
  if (requested.model && receipt.effectiveModel && receipt.effectiveModel !== requested.model) {
    errors.push(`model mismatch: requested ${requested.model}, got ${receipt.effectiveModel}`);
  }
  return errors.length === 0
    ? { ok: true, code: null, errors: [] }
    : { ok: false, code: "ADMISSION_MISMATCH", errors };
}
