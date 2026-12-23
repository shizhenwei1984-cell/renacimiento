import fs from "node:fs";
import path from "node:path";

export function loadOperationsContract(repoRoot) {
  const filePath = path.join(repoRoot, "contracts", "operations.json");
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (raw.schemaVersion !== 1 || !raw.operations || typeof raw.operations !== "object") {
    throw new Error("Invalid contracts/operations.json");
  }
  return raw;
}

export function evaluateOperationGate(contract, operationId, evidence) {
  const spec = contract.operations[operationId];
  if (!spec) {
    return {
      allowed: false,
      status: "BLOCKED",
      reasons: [`Unknown operationId: ${operationId}`],
      disclosures: [],
    };
  }

  const reasons = [];
  const disclosures = [];

  // 1. Durable storage check for resumable / parallel_fanout lifecycles
  if (
    (spec.lifecycle === "resumable_ledger" || spec.lifecycle === "parallel_fanout") &&
    evidence.durableStorePermitted !== true
  ) {
    reasons.push(`Operation ${operationId} requires durable ledger storage (lifecycle=${spec.lifecycle})`);
  }

  // 2. Authority enforcement: preventive before release vs audit-only post-check
  if (spec.authority === "read_only_enforced") {
    if (evidence.readOnlyPreventive !== true) {
      reasons.push(
        `Operation ${operationId} requires preventive read_only_enforced before work release (audit-only guard is insufficient)`
      );
    }
  } else if (spec.authority === "read_only_audited") {
    if (evidence.readOnlyPreventive !== true && evidence.readOnlyAuditGuard !== true) {
      reasons.push(`Operation ${operationId} requires preventive read-only or verified audit guard`);
    }
  }

  // 3. Placement vs preventive confinement (strictly distinguished!)
  if (spec.placement === "independent_confined" || spec.placement === "blinded_sanitized") {
    if (evidence.isolationEnforced !== true) {
      reasons.push(
        `Operation ${operationId} requires preventive confinement (isolation_enforced=true); materialized placement alone is insufficient`
      );
    }
  } else if (spec.placement === "independent_placed") {
    if (evidence.isolationEnforced !== true && evidence.snapshotMaterialized !== true) {
      reasons.push(`Operation ${operationId} requires verified independent placement`);
    }
  }

  if (spec.placement === "blinded_sanitized" && evidence.canSuppressBlindedMetadata !== true) {
    reasons.push(`Operation ${operationId} requires transport able to suppress revealing metadata for blinded candidates`);
  }

  // 4. Transcripts requirement
  if (spec.transcripts === "raw_file_open_audit") {
    if (evidence.rawFileOpenTranscript !== true) {
      reasons.push(`Operation ${operationId} requires raw file-open transcript audit evidence`);
    }
  } else if (spec.transcripts === "scoped_transcript_or_qualified_fallback") {
    if (evidence.rawFileOpenTranscript !== true && evidence.scopedTranscriptSummary !== true) {
      if (spec.fallback?.transcripts) {
        disclosures.push(`transcripts fallback: ${spec.fallback.transcripts}`);
      } else {
        reasons.push(`Operation ${operationId} requires scoped transcript evidence`);
      }
    }
  }

  // 5. Vendor independence requirement
  if (spec.vendorIndependence === "required") {
    if (evidence.crossVendorAvailable !== true) {
      reasons.push(`Operation ${operationId} requires verified cross-vendor independence`);
    }
  } else if (spec.vendorIndependence === "preferred_disclose_skip") {
    if (evidence.crossVendorAvailable !== true) {
      disclosures.push(
        `vendorIndependence fallback: ${spec.fallback?.vendorIndependence ?? "disclose_single_vendor"}`
      );
    }
  }

  if (reasons.length > 0) {
    return { allowed: false, status: "BLOCKED", reasons, disclosures };
  }
  return { allowed: true, status: "OK", reasons: [], disclosures };
}
