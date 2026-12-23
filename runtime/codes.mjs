/**
 * Canonical error, BLOCKED, settlement, and warning code catalog for renacimiento Slice 2.
 * Every code maps to { code, layer, status, cliExit, nextAction }.
 */

const RAW_CODES = {
  // ADE Resolution (exit 3)
  ADE_UNRESOLVED: { layer: "resolution", status: "BLOCKED", cliExit: 3, nextAction: "Pass --adapter <id>, supply --mcp-inventory -, or configure a trusted .renacimiento/ade.json." },
  SESSION_SIGNALS_INCOMPLETE: { layer: "resolution", status: "BLOCKED", cliExit: 3, nextAction: "Re-run with --mcp-inventory - (active server->tools JSON) or --mcp-none, or pass explicit --adapter <id>." },
  AMBIGUOUS_ACTIVE_ADE: { layer: "resolution", status: "BLOCKED", cliExit: 3, nextAction: "Disambiguate explicitly with --adapter <id> (and --route <r> when multiple routes apply)." },
  ADAPTER_MISMATCH: { layer: "resolution", status: "BLOCKED", cliExit: 3, nextAction: "Resume from the original ADE/route/session pinned in ledger.json, or cancel the run." },
  ADAPTER_NOT_FOUND: { layer: "resolution", status: "BLOCKED", cliExit: 3, nextAction: "Inspect installed adapters with `renacimiento doctor` and choose a valid --adapter <id>." },
  BUNDLE_PIN_UNAVAILABLE: { layer: "resolution", status: "BLOCKED", cliExit: 3, nextAction: "Restore the pinned bundleRevision before resuming, or inspect offline status / cancel." },

  // Host / Surface (exit 3)
  HOST_NOT_FOUND: { layer: "host", status: "BLOCKED", cliExit: 3, nextAction: "Install or expose the target ADE host binary/MCP server and re-run `renacimiento doctor --host`." },
  HOST_UNAVAILABLE: { layer: "host", status: "BLOCKED", cliExit: 3, nextAction: "Ensure the target ADE daemon/host is running and reachable." },
  HOST_CAPABILITY_MISSING: { layer: "host", status: "BLOCKED", cliExit: 3, nextAction: "Upgrade or reconfigure the host surface to provide the missing capability or route." },
  HOST_VERSION_UNSUPPORTED: { layer: "host", status: "BLOCKED", cliExit: 3, nextAction: "Upgrade the ADE host to a supported version." },
  HOST_AUTHORIZATION_REQUIRED: { layer: "host", status: "BLOCKED", cliExit: 3, nextAction: "Obtain explicit user authorization before invoking this host operation." },
  HOST_CLI_SHIM_UNSUPPORTED: { layer: "host", status: "BLOCKED", cliExit: 3, nextAction: "Point to the real host executable rather than an unsupported .cmd shim." },
  HOST_EXECUTABLE_UNTRUSTED: { layer: "host", status: "BLOCKED", cliExit: 3, nextAction: "Do not execute host binaries located inside the project root; use a trusted system binary." },
  HOST_SESSION_UNOWNED: { layer: "host", status: "BLOCKED", cliExit: 3, nextAction: "Verify the active host owns this session/project, or pass explicit --adapter/--route." },
  HOST_RESPONSE_INVALID: { layer: "host", status: "BLOCKED", cliExit: 3, nextAction: "Inspect the malformed host response and re-verify host compatibility." },

  // Gate / Source (exit 3)
  GATE_UNSATISFIED: { layer: "gate", status: "BLOCKED", cliExit: 3, nextAction: "Inspect `renacimiento doctor --host` for the missing operation requirement." },
  DURABLE_STORE_UNAVAILABLE: { layer: "gate", status: "BLOCKED", cliExit: 3, nextAction: "Ensure external run storage (${XDG_STATE_HOME}/renacimiento) is writable outside the repo." },
  CONFINEMENT_UNPROVEN: { layer: "gate", status: "BLOCKED", cliExit: 3, nextAction: "Use a host that attests preventive confinement before work release." },
  READ_ONLY_UNPROVEN: { layer: "gate", status: "BLOCKED", cliExit: 3, nextAction: "Use a host that attests preventive read-only enforcement before work release." },
  SOURCE_SHAPE_UNSUPPORTED: { layer: "gate", status: "BLOCKED", cliExit: 3, nextAction: "Resolve submodules, nested git repos, or unmerged index entries before dispatch." },
  SOURCE_REF_UNPINNABLE: { layer: "gate", status: "BLOCKED", cliExit: 3, nextAction: "Attach HEAD to a named branch ref before dispatching on this ADE." },
  SOURCE_DIGEST_MISMATCH: { layer: "gate", status: "BLOCKED", cliExit: 3, nextAction: "Re-prepare the source copy/snapshot; working tree or branch drifted." },
  DIRTY_TRANSFER_UNSUPPORTED: { layer: "gate", status: "BLOCKED", cliExit: 3, nextAction: "Commit or stash working tree changes, or use an ADE that verifies dirty transfer." },
  PLACEMENT_UNVERIFIED: { layer: "gate", status: "BLOCKED", cliExit: 3, nextAction: "Provide verified independent placement per seat before releasing work." },

  // Dispatch / Blinding (exit 1, 3, 7, 10, 12)
  REPORT_MISSING: { layer: "dispatch", status: "FAILED", cliExit: 1, nextAction: "Worker exited without a valid correlated renacimiento-report block; inspect worker output." },
  SETTLED_ISSUES: { layer: "dispatch", status: "ISSUES", cliExit: 7, nextAction: "Phase settled cleanly with ISSUES verdict; triage reported findings." },
  SETTLED_INCOMPLETE: { layer: "dispatch", status: "INCOMPLETE", cliExit: 7, nextAction: "Phase settled cleanly with incomplete evidence/coverage; review gaps." },
  HOST_CALL_PENDING: { layer: "dispatch", status: "HOST_CALL_PENDING", cliExit: 10, nextAction: "Execute the listed MCP calls verbatim and resume via `--op <opId> --results -`." },
  HUMAN_RESPONSE_REQUIRED: { layer: "dispatch", status: "HUMAN_RESPONSE_REQUIRED", cliExit: 12, nextAction: "Obtain explicit human confirmation or approval before proceeding." },
  JOURNAL_DIVERGED: { layer: "dispatch", status: "BLOCKED", cliExit: 3, nextAction: "Resume using the pinned bundleRevision CLI or inspect journal mismatch." },
  UNCERTAIN_LAUNCH: { layer: "dispatch", status: "BLOCKED", cliExit: 3, nextAction: "Reconcile uncertain effect manually; automatic replay is forbidden without proof." },
  ADMISSION_MISMATCH: { layer: "dispatch", status: "BLOCKED", cliExit: 3, nextAction: "Admission did not match requested authority/placement/model; keep seat in denominator." },
  MISSING_ROLE_IN_GROUP: { layer: "dispatch", status: "BLOCKED", cliExit: 3, nextAction: "One or more seats in the submitted group were omitted by the host." },
  UNCORRELATED_WAIT: { layer: "dispatch", status: "BLOCKED", cliExit: 3, nextAction: "Host wait could not be correlated to the active runId/seatId; do not answer blindly." },
  ARTIFACT_UNVERIFIED: { layer: "dispatch", status: "BLOCKED", cliExit: 3, nextAction: "Reported artifact failed provenance, root containment, or SHA-256 verification." },
  AUDIT_GUARD_VIOLATION: { layer: "dispatch", status: "BLOCKED", cliExit: 3, nextAction: "Read-only audited phase detected caller workspace mutation." },
  RUN_LOCKED: { layer: "dispatch", status: "BLOCKED", cliExit: 3, nextAction: "Wait for the active lock holder to complete or recover stale lock." },
  BLINDING_TRANSPORT_LEAK: { layer: "dispatch", status: "BLOCKED", cliExit: 3, nextAction: "Active ADE cannot suppress revealing metadata or user-scope skills for blinded candidates." },
  BLINDING_CONTAMINATION: { layer: "dispatch", status: "BLOCKED", cliExit: 3, nextAction: "Remove banned tokens or visible skills from the blinded candidate sandbox." },

  // Roles / Setup (exit 3)
  INVALID_ROLE_CONFIG: { layer: "setup", status: "BLOCKED", cliExit: 3, nextAction: "Fix schema validation errors in the role configuration file." },
  EXPLICIT_CONFIG_MISSING: { layer: "setup", status: "BLOCKED", cliExit: 3, nextAction: "Provide an existing file path to --roles." },
  TRUST_EXPANSION_FORBIDDEN: { layer: "setup", status: "BLOCKED", cliExit: 3, nextAction: "Remove authority-expanding options (permission, bypass, endpoints, credentials) from role config." },
  PROJECT_CONFIG_UNTRUSTED: { layer: "setup", status: "BLOCKED", cliExit: 3, nextAction: "Review the project config with `renacimiento setup trust` and approve with `--expect <reviewDigest>`." },
  ROLE_OPTION_STALE: { layer: "setup", status: "BLOCKED", cliExit: 3, nextAction: "Re-run `renacimiento setup plan` against the live host catalog." },
  CONFIG_CHANGED: { layer: "setup", status: "BLOCKED", cliExit: 3, nextAction: "Target config changed concurrently; re-run plan/trust review." },
  PLAN_DIGEST_MISMATCH: { layer: "setup", status: "BLOCKED", cliExit: 3, nextAction: "Plan digest does not match --expect; re-generate plan and inspect diff." },
  CONFIG_PIN_MISMATCH: { layer: "setup", status: "BLOCKED", cliExit: 3, nextAction: "Pinned configSha256 drifted from disk; re-verify before resuming." },

  // Distribution (exit 3, 4, 5, 6)
  SERVER_VISIBILITY_UNPROVEN: { layer: "distribution", status: "BLOCKED", cliExit: 3, nextAction: "Ensure worker-visible skill roots are readable by the local server before registering." },
  FOREIGN_COLLISION: { layer: "distribution", status: "REFUSED", cliExit: 4, nextAction: "Choose a non-colliding --prefix (e.g. --prefix rn-) or retire the foreign entry." },
  SYMLINK_COLLISION: { layer: "distribution", status: "REFUSED", cliExit: 4, nextAction: "Remove unexpected symlinks at the target path." },
  USER_EDITED_TARGET: { layer: "distribution", status: "REFUSED", cliExit: 4, nextAction: "Target entry was edited or contains unknown files/mode changes; back up and remove manually." },
  CORRUPT_MARKER: { layer: "distribution", status: "REFUSED", cliExit: 4, nextAction: "Inspect corrupt or legacy ownership marker before replacing." },
  INVALID_NAME_COMPONENT: { layer: "distribution", status: "REFUSED", cliExit: 4, nextAction: "Use only lowercase alphanumerics, hyphen, or underscore without path separators." },
  PROJECT_TARGET_NOT_IGNORED: { layer: "distribution", status: "REFUSED", cliExit: 4, nextAction: "Add the self-contained project target path to .gitignore before installing." },
  AMBIGUOUS_TARGET: { layer: "distribution", status: "REFUSED", cliExit: 4, nextAction: "Pass an explicit --target path to disambiguate." },
  TARGET_NOT_FOUND: { layer: "distribution", status: "REFUSED", cliExit: 4, nextAction: "Verify the target path or WSL distro exists." },
  SERVER_NOT_LOCAL: { layer: "distribution", status: "REFUSED", cliExit: 4, nextAction: "Run server_verified attachment locally on the server host as the matching user." },
  WSL_DISTRO_STOPPED: { layer: "distribution", status: "REFUSED", cliExit: 4, nextAction: "Start the target WSL distro manually or install from inside WSL." },
  INSTALL_LOCKED: { layer: "distribution", status: "REFUSED", cliExit: 4, nextAction: "Wait for the active install transaction lock holder to exit." },
  INSTALL_ERROR: { layer: "distribution", status: "FAILED_ROLLED_BACK", cliExit: 5, nextAction: "Inspect error details; prior state was rolled back." },
  INSTALL_RECOVERY_REQUIRED: { layer: "distribution", status: "RECOVERY_REQUIRED", cliExit: 6, nextAction: "Run `renacimiento doctor` or retry installation to recover the interrupted journal." },

  // Non-fatal Warnings (exit 0)
  SCRIPT_RUNTIME_MISSING: { layer: "warning", status: "WARNING", cliExit: 0, nextAction: "Install the optional script runtime (e.g. python3/bun) if using bundled helper scripts." },
  VISIBILITY_UNKNOWN: { layer: "warning", status: "WARNING", cliExit: 0, nextAction: "Optional diagnostic visibility check could not confirm all roots." },
  DUPLICATE_VISIBILITY_WARNING: { layer: "warning", status: "WARNING", cliExit: 0, nextAction: "Multiple loaders read overlapping roots; inspect `renacimiento doctor`." },
  BUDGET_NOT_SCALED: { layer: "warning", status: "WARNING", cliExit: 0, nextAction: "Host did not advertise an ordered effort ladder; baseline options kept." },
  MODEL_UNVERIFIED: { layer: "warning", status: "WARNING", cliExit: 0, nextAction: "Opaque model string could not be pre-verified against a host model catalog." },
  INSTALLED_PENDING_APPROVAL: { layer: "warning", status: "WARNING", cliExit: 0, nextAction: "Complete the printed host approval command (e.g. `orca plugin dev load`)." },
  ADE_OVERRIDE_CONFLICTS_WITH_SESSION: { layer: "warning", status: "WARNING", cliExit: 0, nextAction: "Explicit ADE override differs from an observed live session signal." },
};

export const CODES = Object.freeze(
  Object.fromEntries(
    Object.entries(RAW_CODES).map(([code, meta]) => [code, Object.freeze({ code, ...meta })])
  )
);

export function getCodeMeta(code) {
  if (typeof code !== "string" || !Object.hasOwn(CODES, code)) return null;
  return CODES[code];
}

export function isKnownCode(code) {
  return getCodeMeta(code) !== null;
}

export function allCodes() {
  return Object.keys(CODES);
}
