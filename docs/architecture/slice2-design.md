# Slice 2 Design: Real Drivers, Unified Runtime ADE Resolution, CLI, Distribution, and Setup

**Status:** Finalized Slice 2 Architecture Design (v2.1 — Round 1 + Round 2 Cross-Review reconciled; Q1–Q4 locked; ready for Unit 1)
**Baseline:** Slice 1 (`3252273`), extending [Multi-ADE Adaptation Architecture (v2.1 + Slice 2 addenda)](./multi-ade.md)
**Runtime Constraint:** Node.js 20+ ESM, zero third-party npm dependencies (`skills/` strictly read-only)

Evidence labels used throughout this document:
- **[ran]**: executed against this repository or a real local binary during design.
- **[doc]**: stated by the target ADE's published documentation or source code.
- **[open]**: not yet established on a live host; treated as `unknown` (fail-closed `BLOCKED`) until verified by live smoke tests (Section 10).

---

## 1. Core Architectural Decisions

| # | Decision | Rationale |
| --- | --- | --- |
| D1 | **Universal journaled exit-10 MCP relay (`runtime/host-op.mjs`) + injected `HostPort`** | Session-scoped MCP hosts (Octopus, attached Paseo, internal T3) authenticate the coordinator session, not a spawned Node CLI process. All host-touching commands (`dispatch`, `setup`, `doctor --host`) share one `opId` journaled continuation (`--op ID --results -`), persisting intent *before* the very first external call (including `probeRuntime` and `prepareSource`). |
| D2 | **Per-call safety classification (`read` / `keyed` / `unkeyed`) + tagged `effectKey`** | Every host I/O call declares its exact replay safety and unique tagged key over `({ kind: "run", id: runId } \| { kind: "op", id: opId }, phaseId?, effectKind, seats?, attemptId?, window?, requestId?, ordinal)`, with `probeGeneration` scoped strictly to `"read"` calls. |
| D3 | **Three-valued lost-launch reconciliation (`found` / `proven_absent` / `unverifiable`)** | Several hosts can prove a launch succeeded but cannot prove it never landed after fast completion; unproven launches stay `BLOCKED` and preserve the denominator. |
| D4 | **Core-owned vs. host-owned evidence split** | Core measures local facts (`durableStorePermitted`, `readOnlyAuditGuard`, `crossVendorAvailable`, `candidateVisibleSkills`); drivers report only host facts (`sessionOwnershipProven`, confinement, suppression), preventing optimistic overclaims. |
| D5 | **Immutable content-addressed bundle + separated ref-counted registry + frontmatter-preserving thin entries** | Fixes 252/299 broken relative links without rewriting `skills/`, preserves all allowed frontmatter verbatim (including `disable-model-invocation: true`), separates immutable bundle payloads from transactional install/attachment/run references, and scopes `active-map.json` honestly to `doctor`, recovery, and managed CLI generation tracking. |
| D6 | **Per-filesystem crash-safe journaled transactions with complete destructive inventory** | In-process rollback cannot survive `SIGKILL` mid-swap, and Windows + WSL cannot share one atomic rename. Each filesystem/distro runs its own locked synced journal with strict component validation, zero-exception symlink refusal, and complete file/dir/mode inventory verification. |
| D7 | **Locked two-phase `setup plan` → `setup apply --expect <digest>` + local-path-scoped project trust** | Operators approve exact rendered bytes under lock; project trust binds `(canonicalProjectPath, repoRootCommitSha?, fileKind, relPath, adapterId, profile, sha256)` so trust never silently transfers across clones or forks. |
| D8 | **Fix shared core first, freeze ALL core/script/existing-adapter paths at `slice2-core-freeze`, then land Orca / Paseo / T3 under `verify-additive.mjs`** | Proves the zero-coupling additive-extension invariant on three real ADEs against both incremental diffs and cumulative frozen paths. |
| D9 | **Unified single-namespace install (default `--prefix rn-`) + pure-declarative fail-closed runtime ADE resolution** | Installing all 5 ADEs with per-ADE prefixes emits 295 entries and collides with existing skills. Default unified install emits **59 entries** (58 portable skills + 1 unified `rn-setup`) backed by one bundle containing all non-`_` `adapters/*/`, evaluates **pure declarative** `adapter.json` v2 detection rules (zero arbitrary JS imports during auto-detection), enforces three-valued MCP inventory (`reported` / `none` / `unreported`), pins the full session/route replay domain into `ledger.json`, and retains optional `--adapter <id> --prefix <p>` pinned installs. |

---

## 2. Empirical Baseline: Slice 1 Defects & Real Host Facts

### 2.1 Slice 1 Defects to Fix Before Adding Hosts **[ran]**

Direct probing and Round 1 cross-review exposed 18 concrete Slice 1 defects at `3252273` that Units 1–8 must close before `slice2-core-freeze`:

| # | Defect | Observed Impact |
| --- | --- | --- |
| B1 | `owned_tree` breaks relative links | 252/299 relative links break after prefixed skill copies while `doctor` reports `ok: true`. |
| B2 | Docs bundle lacks ownership marker | User edits to installed docs are silently overwritten and missed by `doctor`. |
| B3 | Docs bundle keyed by adapter instead of multi-ref registry | Uninstalling prefix `a-` deletes docs needed by coexisting prefix `b-` or live runs. |
| B4 | Rollback skips docs bundle restoration | Mid-swap failure returns `FAILED_ROLLED_BACK` while leaving prior docs deleted. |
| B5 | Killed install is unrecoverable | `SIGKILL` mid-swap leaves mixed revisions and a stray stage dir while `doctor` passes. |
| B6 | Executable bits & full tree inventory unchecked | Stripping `+x` passes `doctor`; `.git`/`node_modules`/nested markers are skipped during hash verification yet deleted on uninstall. |
| B7 | `native_plugin` is only a label | Falls through to `owned_tree` and emits no plugin manifest. |
| B8 | Terminal seats are not absorbing across all events | Late `SEAT_ADMITTED` or `HOST_REQUEST_OPENED` revives a settled seat while `phaseStatus` stays `settled`. |
| B9 | `human_only` & responder action not enforced in reducer | Coordinator can answer a `human_only` pending request or allow a deny-only checkpoint. |
| B10 | Reconciliation is a no-op; `SEAT_REPORT` ignores actor identity | `RECONCILED_OBSERVATION` is ignored, and `SEAT_REPORT` with `taskId=Y` settles seat admitted with `taskId=X`. |
| B11 | Gate has prototype fail-open & skips dimensions | `evaluateOperationGate` accepts `"toString"` via prototype lookup and skips `write_*`, `freshContext`, `sourceTransfer`, `artifactReturn`, `candidateVisibleSkills`, and null `parentVendor`. |
| B12 | Role validation is shallow | Nested `options.permission: "full"`, unadvertised efforts, and unknown cardinalities resolve as `OK`. |
| B13 | Only `joinPolicy: "all"` settles; duplicate seats overwrite; all-cancelled verdict is `null` | `any`/`milestone` are ignored, duplicate `seatId`s silently overwrite, and all-cancelled phases settle with `verdict: null`. |
| B14 | Eager import breaks isolation | One broken adapter throws inside `discoverAdapters` and blocks all healthy adapters. |
| B15 | `buildBlindedCandidateBrief` cannot distinguish zero-skills control C | `injectedSkills: ["rn-tdd"]` returns `OK` even when zero-skills control requires an empty skill set. |
| B16 | Prefix/profile path joins lack component validation | Path-bearing `--prefix` or `--profile` can escape target roots. |
| B17 | `buildWorkerBrief` lacks `WorkerContext` & adapter identity | Ordinary workers receive raw paths without typed `WorkerContext`. |
| B18 | Pinned `setup` naming diverges (`oct-octopus-setup` vs `oct-setup`) | Pinned installs double-prefix the setup entry instead of emitting canonical `<prefix>setup`. |

### 2.2 Real Host Facts Correcting Slice 1 Assumptions

| ADE | Slice 1 Assumption | Verified Reality |
| --- | --- | --- |
| **Octopus** | Preventive read-only available; `list_peers` lists models; `read_session` proves terminal state | Live host reports `strict_isolation: false` **[ran]**; `list_peers` returns agents/surfaces/optional `model_vendor` (sometimes `null`), not model/effort catalogs **[ran]**; `read_session` is a summary (cannot alone prove terminal report), `await_events` inbox is bounded/global with separate creation vs. result delivery IDs, and `source_snapshot_id` is in-run only **[doc]**. |
| **SE** | `se team --key K --role seat:role` with per-seat cwds | Real CLI is `se team run --label L --provider P --model M --reasoning R --prompt T ... --notify self --idempotency-key K --worktree W --output json` **[ran]**. One `team run` binds **one** `--worktree`; caller identity relies on SE host env vars (e.g. `SUPER_ENGINEERING_*`, to confirm in P8); `--worktree` support for external clones vs `git worktree add` is open (P10). |
| **Orca** | Hard 4-worker limit; plugin ships skills | ~4 concurrent workers is policy guidance **[doc]**; `contributes.skills` in Orca manifest v2 is reserved and must remain empty **[doc]**, so skills publish as ordinary entries while the plugin provides commands/refresh. |
| **Paseo** | Dedicated server skill registration API | Paseo does not natively own external skill bundles **[doc]**; attached MCP children share caller workspace unless `create_workspace` provisions a worktree with an explicit `refs/heads/<name>` base (and resulting HEAD SHA must be verified against moving branches) **[doc]**. |
| **T3 Code** | Narrow runtime modes enforce read-only; exit 2 proves active-run wait | Narrow modes pause for approval rather than enforcing read-only **[doc]**; CLI exit 2 counts thread-wide pending requests that may belong to an earlier run while still printing our `runId`, and calling `t3 thread send` on a waiting thread delivers the message as the answer **[doc]**. |

### 2.3 Honest Day-1 Operation Coverage

Evaluating `contracts/operations.json` against live evidence requires fixing B11 first (Slice 1's preliminary `4/11` and `9/11` counts ran on the pre-fix gate, where `9/11` also assumed verified cross-vendor evidence; `8/11` without it). After Unit 3 fixes all gate dimensions, `doctor --host` computes and prints the exact per-route allowed vs. blocked operation table from complete evidence vectors (never inferred from installed binaries). Slice 2 stays strictly fail-closed (Locked Q1).

---

## 3. Core Runtime Architecture

### 3.1 Pure-Declarative Runtime Active-ADE Resolution (`runtime/ade-resolver.mjs`)

Unified skill entries carry an immutable **`InstallContext`** (bundle location + prefix + mode), not a hardcoded `adapterId`. Pure single-agent skills (`tdd`, `unslop`, `bro`, `in-your-own-words`, `principle-*`, `statechart`, local `show-me-your-work`, non-delegated `architect`) resolve entirely inside `canonicalCoreRoot` and **succeed even when zero ADEs are active**.

Whenever an operation needs ADE-specific behavior (delegated dispatch, role routing, setup, host transcript audit, or `doctor --host`), `runtime/ade-resolver.mjs` resolves the active ADE from **pure declarative manifest data** — with **zero central `switch (ade)`** and **zero adapter JS imports during auto-detection**:

#### Pure-Declarative Manifest Detection & Host Env Contract (`adapter.json` v2)

Each `adapters/<id>/adapter.json` (`schemaVersion: 2`) replaces executable `detectEntry` with pure declarative rules plus explicit host-process env passthrough:

```ts
type DetectionRule = {
  route: string;                  // e.g. "attached_mcp", "internal_mcp", "host_cli", "outside_mcp"
  tier: "session_mcp" | "session_env";
  /** Exact non-secret session env var names (verified non-secret by verify-adapters.mjs) */
  envPresent?: string[];
  /** Qualified server->tools match: server name and/or required tool subset on the SAME server */
  mcpServer?: string;
  mcpRequiredTools?: string[];    // all tools must appear on the same server entry
  /** External/unhosted routes (e.g. outside_mcp, external CLI) MUST set false (Tier 0 only) */
  autoBindAllowed: boolean;
};

type AdapterManifestV2 = {
  schemaVersion: 2;
  id: string;
  displayName: string;
  version: string;
  defaultPrefix: string;
  driverEntry: string;
  distributionMode: "pointer_stub" | "owned_tree" | "native_plugin" | "server_verified";
  allowUserDefaultRoles: boolean;
  setupSkill: string;
  docs: { dispatch: string; roleConfig: string; runtime: string };
  detection: {
    rules: DetectionRule[];
  };
  /** Env vars forwarded ONLY to this selected adapter's host CLI subprocess (never logged, distinct from detection) */
  hostProcessEnv?: string[];
  /** Optional additive loader-root contributions merged with distribution/harness-roots.json */
  harnessRoots?: HarnessRootContribution[];
  extensions?: Record<string, unknown>;
};
```

**Hard isolation, anti-sniffing & trust invariants**:
1. **Zero JS execution during auto-detection**: `ade-resolver.mjs` reads only schema-validated `adapter.json` v2 manifests. A broken `driver.mjs` in adapter B can never crash, hang, or access `process.env` when adapter A is active (closing B14 permanently). Only the *single* resolved adapter's `driverEntry` is imported—and only after realpath containment, no-symlink verification, and bundle digest verification.
2. **Verifier-enforced signal hygiene**: `scripts/verify-adapters.mjs` rejects secret-like env key names (`TOKEN`, `KEY`, `SECRET`, `PASS`, `AUTH`, `COOKIE`), rejects overlapping MCP/env detection rules across distinct adapters, rejects bare ambiguous singleton tool names like `delegate_task` without a server qualifier, and emits generated redacted evidence labels (`mcp:<server>`, `env:<KEY>`) directly in core—never raw env values.
3. **Never sniff installed binaries or OS processes**: Detection never inspects `PATH`, `~/.config`, `/Applications`, sockets, credentials, or running process lists.
4. **Three-valued structured MCP inventory**: Because a spawned Node CLI cannot read the parent agent's live MCP session directly (D1), every resolving CLI command (`resolve-ade`, `dispatch start`, `setup`, `doctor --host`) accepts the exact same structured inventory input via stdin JSON or file (never interpolated into a shell command string):
   - `--mcp-inventory -` or `--mcp-inventory-file <path>` → `{ state: "reported", servers: { "<serverName>": ["toolA", "toolB"] } }` (tools bound strictly to their owning server).
   - `--mcp-none` → `{ state: "none", servers: {} }` (explicitly attested zero active MCP servers).
   - Neither flag supplied → `{ state: "unreported" }`.
5. **No silent env-only bind when MCP inventory is `unreported`**: If `mcpInventory.state === "unreported"` and Tier 1 finds an env-only match (e.g. an Octopus or Paseo session running inside an Orca terminal where the caller forgot to report MCP servers) or zero matches, resolution fails closed with **`SESSION_SIGNALS_INCOMPLETE`** (exit `3`) instead of silently binding the env-only ADE!
6. **Live session ownership & executable provenance**: Selection alone never authorizes dispatch. `probeRuntime` must prove **`sessionOwnershipProven === true`** (`HOST_SESSION_UNOWNED`, exit `3` if false or unknown): for hosted session routes, the live host confirms it owns this session and project; for Tier-0-only external routes (`outside_mcp`, external CLI), ownership means the live host proves it owns the target project/workspace and accepts this caller (caller-session ownership is not claimed). External/unhosted routes (`outside_mcp`, external CLI) set `autoBindAllowed: false` and can only bind via Tier 0. Host CLI resolution refuses executables located inside the current project root (`HOST_EXECUTABLE_UNTRUSTED`, exit `3`).

#### Strict Resolution Precedence & Conflict Matrix

| Tier | Source | Behavior & Conflict Rules |
| :---: | --- | --- |
| **0a** | Explicit `--adapter <id>` (plus optional `--route <r>`) CLI flag | Selects `<id>` (unknown → **`ADAPTER_NOT_FOUND`**, exit `3`). If `<id>` has >1 eligible route (e.g. T3 `outside_mcp` vs `host_cli`) and `--route` is omitted, fails closed **`AMBIGUOUS_ACTIVE_ADE`** (exit `3`); invalid `--route` fails closed (`HOST_CAPABILITY_MISSING`). Evaluates safe declarative Tier-1 rules in core without importing other drivers; if another live ADE is unambiguously signaled, emits non-fatal warning `ADE_OVERRIDE_CONFLICTS_WITH_SESSION`. Still runs `probeRuntime` fail-closed. |
| **0b** | `pinnedAdapterId` (from a pinned skill entry) | Static binding when no explicit `--adapter` overrides it (pinned entries invoke CLI with `--adapter <pinnedId>`). Same override warning if a different live ADE is signaled. |
| **0c** | `RENACIMIENTO_ADE=<id>` env var | Explicit env override when neither `--adapter` nor a pinned entry applies (`ADAPTER_NOT_FOUND` if unknown; `ADE_OVERRIDE_CONFLICTS_WITH_SESSION` if a different live ADE is signaled). |
| **1** | Live active session signals (`session_mcp` ∪ `session_env`, `autoBindAllowed: true` only) | - If `mcpInventory.state === "unreported"` and any env rule matches (or 0 match): fail closed **`SESSION_SIGNALS_INCOMPLETE`** (exit `3`).<br>- If **≥ 2 distinct adapters** match across `session_mcp` ∪ `session_env`: fail closed **`AMBIGUOUS_ACTIVE_ADE`** (exit `3`), listing every matched adapter, redacted evidence labels, and remediation.<br>- If **1 distinct adapter** matches: bind it (`session_mcp` route preferred over `session_env` route within the same adapter; dual same-tier routes within one adapter require explicit `--route` or fail closed `AMBIGUOUS_ACTIVE_ADE`).<br>- If **0 adapters** match (`mcpInventory` is `reported` or `none`): proceed to Tier 2. |
| **2** | Optional local-path-scoped trusted project default (`.renacimiento/ade.json`) | Consulted **only** when Tier 1 yields 0 matches (never overrides a live Tier-1 signal). Requires exact digest match in `<configRoot>/trust.json` bound to local project path + file kind + relPath (untrusted → **`PROJECT_CONFIG_UNTRUSTED`**, exit `3`). |
| **None** | Zero matches after Tier 2 | Pure single-agent skills never call `resolve-ade` and succeed. Any delegated/role-routed/setup/host-doctor operation fails closed with **`ADE_UNRESOLVED`** (exit `3`) — zero silent downgrade to harness-native subagents (Locked Q4). |

#### Full Session/Replay-Domain Pinning, Resume Semantics & `WorkerContext`

- **Full pinned replay domain in `ledger.json`**: Before the very first external call, `dispatch start` persists:
  ```ts
  type PinnedRunDomain = {
    adapterId: string;
    adapterVersion: string;
    route: string;
    selectionSource: "explicit_flag" | "pinned_entry" | "env_override" | "tier1_session" | "tier2_project_default";
    observedSignals: string[];
    callerSessionId: string | null;
    hostIdentity: string;
    providerInstance: string | null;
    keyScope: { scope: "session" | "caller" | "global" | "none"; tokenRef: string | null };
    projectIdentity: string;
    profile: string | null;
    distributionMode: string;
    roleConfigRef: string | null;
    configSha256: string | null;
    bundleRevision: string;
    canonicalCoreRoot: string;
  };
  ```
- **Resume / Answer / Cancel / Status rules (never strands valid `--adapter` runs)**:
  1. `dispatch resume` re-executes the pinned `bundleRevision`'s CLI binary (`BUNDLE_PIN_UNAVAILABLE`, exit `3` if missing) and resolves the ledger **before** consulting current install/config state.
  2. Never re-runs Tier-1/Tier-2 auto-selection and never switches routes mid-run.
  3. Rejects with **`ADAPTER_MISMATCH`** (exit `3`) **only** when: (a) caller explicitly passes a contradictory `--adapter <other>`, OR (b) the pinned driver's live re-attestation proves the current transport/route/caller-session/key-scope no longer matches the pinned replay domain (e.g., T3 internal keyed retry in a different provider session or Paseo `attached_mcp` → `external_cli` drift).
  4. A differing ambient env signal on an explicit-override run (e.g. `--adapter se` inside an Orca terminal) emits a non-fatal warning rather than stranding `resume`.
  5. `dispatch status` works strictly offline (read-only ledger inspection); `dispatch cancel` is always allowed whenever the pinned transport is reachable.
- **Dedicated `WorkerContext` (zero coordinator paths or ledger pointers)**:
  - Ordinary workers receive an immutable `WorkerContext { adapterId, runId, seatId, attemptId, workerCoreRoot, bundleRevision }` mapped strictly to worker-local roots—never the coordinator's `canonicalCoreRoot` or `ledger.json` path.
- **Blinded candidates (`eval`, `no-prose` zero-skills control)**:
  - Blinded runs never receive `WorkerContext` or thin-entry wrappers. `evaluateOperationGate` requires positive `candidateVisibleSkills` and `skillSuppressionProven === true` across all loader scopes (user, project, global, provider cache). `no-prose` Condition C (`armKind: "control_zero_skills"`) enforces `candidateVisibleSkills.length === 0` (even innocuous skills like `rn-tdd` fail closed with `BLINDING_CONTAMINATION`) and binds mandatory `raw_file_open_audit` (never inheriting `eval`'s transcript fallback).

### 3.2 Universal Host-Operation Relay & `HostPort` Journal (`runtime/host-op.mjs`, `runtime/host-port.mjs`)

```mermaid
sequenceDiagram
    participant A as Coordinator Agent
    participant C as CLI (dispatch / setup / doctor)
    participant L as Op/Run Ledger & Journal
    participant D as Adapter Driver
    participant H as ADE Host

    opt Unified entry (no pinned adapterId)
        A->>C: resolve-ade --mcp-inventory - --json (stdin JSON)
        C-->>A: bound adapterId + route + adapter docs paths
    end
    A->>C: dispatch start / setup plan / doctor --host [--adapter ID | --mcp-inventory -]
    C->>L: acquire lock + fsync opId/runId + pinned adapter/route + run ref BEFORE first I/O
    C->>L: fsync probe/prepare effect intent
    C->>D: probeRuntime (fresh probeGeneration), prepareSource
    alt CLI host (SE, Orca, external Paseo/T3)
        D->>H: process.run (journaled, hostProcessEnv allowlist)
        H-->>D: receipt
    else Session-scoped MCP (Octopus, attached Paseo, internal T3)
        D->>L: journal calls as issued (stepId, requestDigest, outstanding set)
        C-->>A: exit 10 + { opId, stepId, calls, requestDigest }
        A->>H: execute calls verbatim
        A->>C: <cmd> --op ID --results - (validated, single-consumer atomic commit)
    end
    C->>L: verify pre-release gate + admission + save ledger + seal
    C-->>A: exit 0 (PASS) / exit 7 (ISSUES) / exit 11 (waiting) / exit 3 (BLOCKED)
    H-->>A: wake (for dispatch)
    A->>C: dispatch resume --run ID --wake -
    C->>D: re-attest pinned replay domain + reconcile exact native IDs + verify artifacts
    C-->>A: exit 0 (PASS) / exit 7 (ISSUES) / exit 1 (FAILED) / exit 3 (BLOCKED)
```

```ts
type CallSafety =
  | "read"     // pure observation; safe to reissue within same probeGeneration
  | "keyed"    // server-proven idempotent across BOTH in-flight and completed history within pinned keyScope
  | "unkeyed"; // anything weaker (unfinished-only dedup, unproven retention, or cross-session scope)

type HostPort = {
  mcp: {
    listTools(req: { callId: string; server: string }): Promise<ToolInventory>;
    call(req: { callId: string; server: string; tool: string; args: object; safety: CallSafety }): Promise<unknown>;
  };
  process: {
    run(req: {
      callId: string; file: string; args: string[]; cwd: string;
      stdin?: string; timeoutMs: number; safety: CallSafety;
      earlyReceipt?: RegExp; // journals native ID immediately when printed to stderr
    }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  };
};
```

**Journal, relay & pre-release invariants**:
1. **Intent precedes ALL external I/O**: Persist `{ opId/runId, pinnedDomain, effectKey, callId, requestSha256, safety, probeGeneration, state: "issued" }` with `fsync` **before** leaving the process — including `probeRuntime`, `prepareSource`, `create_workspace`, `openPhase`, `launchGroup`, `respondToRequest`, `cancelSeat`, and `sealPhase`.
2. **Tagged `effectKey`**: `rn2-` + first 24 hex chars of SHA-256 over canonical tuple `({ kind: "run", id: runId } | { kind: "op", id: opId }, phaseId ?? "", effectKind, seats ?? [], attemptId ?? 0, window ?? 0, requestId ?? "", ordinal)`. Works identically for both `dispatch` runs and `setup`/`doctor` ops so separate effects or distinct identical ops never collide.
3. **Single-consumer atomic relay continuation**: `--op ID --results -` validates `(opId, stepId, callId, requestDigest)`, bounds payload size, rejects stale/duplicate submissions, commits each call outcome atomically with consumption, and handles partial multi-call interruptions by reconciling already-issued `unkeyed` calls rather than blindly reissuing.
4. **Fresh probe generations (reads only)**: Mutation history replays deterministically from the journal; `probeGeneration` increments **only for `"read"` calls** on each new resume turn so stale probe observations never freeze forever while mutating effects never re-issue under a new generation.
5. **Pre-release enforcement**: Substantive work prompts are released ONLY when either (a) the host proves pre-prompt enforcement before launch, or (b) the host supports inert bootstrap → verified admission → explicit work release. Otherwise `evaluateOperationGate` blocks before sending substantive prompt bytes.
6. **Process hygiene**: `shell: false`, explicit env allowlist (`PATH` + minimal locale/temp + selected adapter's `hostProcessEnv`, never logged), capped stdout/stderr, briefs passed via files/stdin (never argv), executables inside project root rejected (`HOST_EXECUTABLE_UNTRUSTED`).
7. **Residual trust disclosure**: On exit-10 MCP relay and stdin `--mcp-inventory`, the coordinator agent faithfully relays calls/results; mitigated by strict receipt schema validation, authoritative reconciliation reads, live `probeRuntime` (`sessionOwnershipProven`), and worker self-checks, documented in every MCP adapter's `docs/dispatch.md`.

### 3.3 Core-Owned Evidence, Exhaustive Gate & Admission Verification (`runtime/evidence.mjs`, `runtime/gate.mjs`, `runtime/artifacts.mjs`)

`runtime/evidence.mjs` separates **core-measured facts** (`durableStorePermitted` via real write/fsync/rename probe, `readOnlyAuditGuard` via `readonly_guard.py`, `crossVendorAvailable` via verified non-null vendor comparison, `candidateVisibleSkills` via loader root inspection) from **driver-reported `HostEvidence`** (`{ value: true | false | "unknown", source }`, including `sessionOwnershipProven` and `skillSuppressionProven`). `unknown` maps strictly to `false`.

Three sequential gates enforce every phase:
1. **`evaluateOperationGate` (fixes B11)**: Uses `Object.hasOwn(contract.operations, operationId)` (rejecting prototype keys like `"toString"`), validates phase/contract schemas strictly, and exhaustively checks **every** declared operation dimension independently (blocking any `unknown` required evidence): `lifecycle`, `authority` (including `write_isolated`/`write_shared`), `placement`, `sourceTransfer`, `artifactReturn`, `freshContext`, `vendorIndependence` (failing closed whenever `parentVendor` is null/unknown), `questionUi`, `approvalGate`, `eventWake`, `periodicScheduler`, `transcripts`, `sessionOwnershipProven` (`HOST_SESSION_UNOWNED`), and blinding visibility (`candidateVisibleSkills`, `skillSuppressionProven`).
2. **`verifySourceReceipt`**: Validates `gitRoot`, `headSha`, `scope`, `sourceDigest`, and `snapshotId` before any prompt release.
3. **`verifyAdmission`**: Validates per-seat effective authority, placement, isolation enforcement, model, and options before transitioning a seat to `running`; rejects silent widening/downgrade or `deduplicated: true` on a fresh seat (`ADMISSION_MISMATCH`), preserves the denominator, and emits cancel.

### 3.4 Reducer & Artifact Admission Hardening (`runtime/dispatch-reducer.mjs`)

`runtime/dispatch-reducer.mjs` stays pure and enforces:
- **Initialization validation**: Rejects empty or duplicate `seatId`s and invalid `joinPolicy` / milestone parameters (fixes B13).
- **Unified event admission validator (fixes B8, B10)**: Every seat event (`SEAT_ADMITTED`, `SEAT_REPORT`, `HOST_REQUEST_OPENED`, `HOST_REQUEST_ANSWERED`, `SEAT_OBSERVED`, `SEAT_SELF_CHECK_FAILED`) passes one validator checking `(seat.status, attemptId, nativeActor/taskId, threadId, activeDeliveryId, nativeRequestId)` *before* dedup or effects.
- **Absorbing terminal states**: Terminal seat states absorb **all** event types (recording `lateObservations` and emitting orphan cancel on late admission; never reopening via `HOST_REQUEST_OPENED` or late `SEAT_REPORT`).
- **Action & responder enforcement (fixes B9)**: Validates both `permittedResponder` (`coordinator` vs `human_only`) and permitted action (e.g. Paseo coordinator may `deny`, while `allow` is `human_only`) before emitting host I/O; clears `human_only` waits only on reconciled `HOST_REQUEST_CLOSED`.
- **Safe early-join finalization (`any` / `milestone`)**: Separates threshold observation from safe finalization — once a threshold is met, stops further queued launches, cancels or drains active seats to proven quiescence before running the final `readonly_guard` audit on `read_only_audited` phases, preserves failed/missing admissions as `BLOCKED` in the denominator, and defines total verdict mapping (including all-cancelled → `CANCELLED`, exit `1`).
- **Generic launch window (`queued` seat state)**: Submits `min(maxGroupSize, freeSlots)` seats; Octopus sets `queue: false` (one sealed batch only).
- **Reconciliation & artifacts**: `SEAT_OBSERVED` and `UNCERTAIN_LAUNCH_RECONCILED` (`found` | `proven_absent` | `unverifiable`) update state deterministically. `runtime/artifacts.mjs` binds every report/artifact strictly to `(runId, seatId, attemptId, nativeActor/taskId)` and approved root containment or native `read_delegated_artifact` SHA-256, never applying patches or promoting branches.

### 3.5 Source Copies, External Run Storage & Uniform Report Envelope

- **External source copies (`runtime/source.mjs`)**: Refuses submodules, nested repos, and unmerged index entries (`SOURCE_SHAPE_UNSUPPORTED`); clones with `git clone --no-hardlinks`, removes `origin` remote, checks out `headSha`, applies staged (`--index`) and unstaged patches separately **[ran]**, copies non-ignored untracked files/symlinks/modes while **excluding ONLY validated, registry-owned install paths** registered in `<dataRoot>/refs/` (never excluding arbitrary unregistered directories that merely contain a `.renacimiento-owner.json` file; unregistered markers inside ordinary source trees are treated as normal source or blocked as suspect markers), and triple-checks `sourceDigest` equality.
- **Run/Op storage (`runtime/ledger-store.mjs`)**: Stored outside the git repo under `${XDG_STATE_HOME:-~/.local/state}/renacimiento/runs/<projectKey>/<runId>/` (and `ops/<opId>/` for `setup`/`doctor` relays, or `%LOCALAPPDATA%` on Windows); refuses paths inside the worktree; uses exclusive file lock + `fsync` file & parent dir; acquires a `"run"` ref on the pinned bundle revision (released only on terminal settlement/cancellation).
- **Uniform report block (`runtime/report.mjs`)**: Every ordinary worker emits a fenced ```` ```renacimiento-report ```` JSON block (`schema: "renacimiento.report/1"`, `seatId`, `attemptId`, `verdict`, `evidence`, `artifacts`), accepted ONLY when correlated to the admitted native actor/run/file provenance. Host exit 0 / `done` / `succeeded` without a valid correlated block settles as `FAILED` (`REPORT_MISSING`), never `PASS`. Blinded candidates never see this format.

---

## 4. Real ADE Drivers (All 5 Target ADEs)

Each `adapters/<id>/driver.mjs` exports `createDriver` (detection lives purely in `adapter.json` v2):

```ts
export function createDriver(ctx: DriverContext): AdapterDriver;
// AdapterDriver = { id, dispatch: DispatchDriver, setup: SetupDriver, distribution: DistributionDriver }
```

| ADE | Declarative Detection (`adapter.json` v2) | Active Route(s) & Auto-Bind | Launch Primitive | Launch Safety | Lost-Launch Recovery | Wake | Independent Placement | Dirty Source |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Octopus** | MCP `server: "octopus-collab"` with `["batch_open","batch_seal","delegate_task","list_peers"]` **[ran]**; env **[open]** (P8) | `attached_mcp` (`autoBindAllowed: true`) | `batch_open` → N×`delegate_task` → `batch_seal` | `unkeyed` | `unverifiable` until P1 settled (`await_events` bounded/global cannot prove absence) | One per batch | `source_snapshot_id` (`materialized=true`, in-run only; confinement requires `isolation_enforced=true`) | Snapshot |
| **SE** | Session env **[open]** (P8; fallback: `--adapter se` / trusted `.renacimiento/ade.json` / pinned install); `hostProcessEnv`: SE caller vars (P8) | `host_cli` (`autoBindAllowed: true` once P8 proves session env, else Tier 0/2) | Single `se team run --idempotency-key K ...` (1–8 roles for `shared`) | `unkeyed` (provisional until P3 proves caller-scoped post-completion retention) | `se team list` → `found`, else `unverifiable` | One per run (`--notify self`) | **1 seat per verified worktree/copy** (pending P10 on external clone vs `git worktree add`; otherwise `PLACEMENT_UNVERIFIED`—never prompt `cd`) | External copy |
| **Orca** | Env `ORCA_CLI_COMMAND` / `ORCA_DEV_REPO_ROOT` **[doc]** (confirm full set in P8; refuse project-local binary) | `host_cli` (`autoBindAllowed: true`) | `run-create` → `task-create` → `worker-start` (1/call, 4-slot policy window) | `unkeyed` | Per-step recovery: pre-`taskId` loss is `unverifiable`; post-`taskId` uses `dispatch-show --task` → `found`, else `unverifiable` (P2) | Per-worker (`worker-show`) | `--worktree new-child` | Blocked |
| **Paseo** | MCP qualified signature `["create_workspace","create_agent","list_pending_permissions"]` **[doc]**; env **[open]** (P8) | `attached_mcp` (`autoBindAllowed: true`); `external_cli` (`autoBindAllowed: false`, Tier 0 only) | `create_workspace` (`refs/heads/<name>` + HEAD SHA verify) + `create_agent` / `paseo run --no-wait` | `unkeyed` | `list_agents({ labels, includeArchived: true })` → `found`, else `unverifiable` | Per-child (attached) / bounded `paseo wait` (external) | `create_workspace` worktree (verify pinned SHA; detached HEAD -> `SOURCE_REF_UNPINNABLE`) | Blocked |
| **T3 Code** | MCP `internal` server + T3 signature **[doc]**; env **[open]** (P8) | `internal_mcp` (`autoBindAllowed: true`); `outside_mcp` & `host_cli` (`autoBindAllowed: false`, Tier 0 only) | `delegate_task` / `t3_thread_launch` / `t3 thread start --wait` | `keyed` (internal, same `keyScope` provider session only), else `unkeyed` | Replay (internal same session only) / `clientRequestId` lookup / `earlyReceipt` `Thread <id>` + `t3 thread show --json` run correlation | Per-task (internal) / bounded wait (external) | `isolation: "worktree"` (internal <= caller ceiling; `outside_mcp` requires explicit placement proof) | Blocked |

### Key Per-ADE Invariants
- **Octopus**: Requires `batch_open`, `batch_seal`, `delegate_task`, `list_peers`, `prepare_source_snapshot`, `await_events`, `read_session`, and `read_delegated_artifact` per needed effect in `tools/list`. Rejects `deduplicated: true` on fresh seats. `needs_input` answer goes to the original thread and rotates `activeDeliveryId`. Failed/ambiguous wake reconciles via exact `await_events(ids, timeout_seconds=0)` (tracking `result_delivery_id` distinct from creation `delivery_id`); `read_session` is diagnostic summary only, never sole proof of a terminal report. Artifacts verified via `read_delegated_artifact` SHA-256.
- **SE**: Resolves `RENACIMIENTO_SE_BIN` → `PATH` → app-bundle paths in `adapters/se/host.json` (refusing executables inside the project root). Forwards `hostProcessEnv` caller vars exclusively to `se` subprocesses. Probes `se --version`, `se status --json`, `se layout capabilities --output json`, and `se team run --help`. Requires `authorization: { kind: "explicit_user_request", quote }` (`HOST_AUTHORIZATION_REQUIRED` if absent). Report files live strictly in external run storage (`--result-file`) and briefs are passed by file (proving non-argv brief transport before enabling). `readonly_guard.py` runs on the caller root before launch and after fan-in (never promoted to preventive read-only).
- **Orca**: Never falls back to bare `orca` on Linux outside Orca terminal; rejects `ORCA_CLI_COMMAND` inside the project root. Rejects `--effort` without `--model`. Uses 4-slot reducer queue; never polls `orchestration check` (which consumes mail). `worker_done` must match both `taskId` and `dispatchId`. Permission prompts are `human_only`. Orca's `orca-plugin.json` v2 renderer lives strictly inside `adapters/orca/` (zero Orca-specific code in core).
- **Paseo**: Never omits `workspaceId` on placed operations; external CLI requires explicit workspace binding and verifies HEAD SHA after `create_workspace` (catching moving `refs/heads/<name>` drift → `SOURCE_DIGEST_MISMATCH`). `list_pending_permissions` opens `(agentId, requestId)` checkpoints: coordinator may `deny`, while `allow` is `human_only` unless explicitly opted in; never sends `updatedPermissions`; preserves existing subscription and `activeDeliveryId`.
- **T3 Code**: Never reuses a thread across attempts. On `host_cli`, launches with `--wait` (without `--json`) and captures stderr `Thread <id>` via `earlyReceipt`, then proves owning `runId` via `t3 thread show --json` before treating the thread as ours. On exit 2, re-verifies current pending request belongs to our `runId` (or the thread's sole run is ours) at answer time; otherwise settles `BLOCKED` (`UNCORRELATED_WAIT`). Never runs `t3 thread send` on a waiting thread prior to correlation.

---

## 5. CLI, Target Discovery & Unified / Pinned Multi-Mode Distribution

### 5.1 Package Metadata & CLI (`bin/renacimiento.mjs`)

Root `package.json` (`"type": "module"`, `"bin": { "renacimiento": "./bin/renacimiento.mjs" }`, `"engines": { "node": ">=20.0.0" }`, zero `"dependencies"`):

```text
renacimiento resolve-ade [--adapter ID] [--route R] [--mcp-inventory -|--mcp-inventory-file F|--mcp-none] [--project PATH] [--json]
renacimiento install     [--adapter ID] [--attach ID,...] [--target ID|PATH] [--scope user|project] [--prefix P] [--profile NAME] [--self-contained] [--dry-run] [--json]
renacimiento uninstall   [--adapter ID] [--detach ID,...] [--target ID|PATH] [--scope user|project] [--prefix P] [--profile NAME] [--dry-run] [--json]
renacimiento doctor      [--adapter ID] [--route R] [--prefix P] [--profile NAME] [--scope user|project] [--project PATH] [--target ID|PATH] [--mcp-inventory -|--mcp-inventory-file F|--mcp-none] [--op ID --results -] [--host] [--json]
renacimiento setup       plan|apply|trust|show|ade-default [--adapter ID] [--route R] [--mcp-inventory -|--mcp-inventory-file F|--mcp-none] [--op ID --results -] [--scope project|user] [--project PATH] [--profile NAME] [--roles PATH] [--answers FILE] [--plan FILE] [--expect DIGEST] [--json]
renacimiento verify      [--adapter ID] [--json]
renacimiento pack        [--adapter ID] --out ABSENT_DIR [--json]
renacimiento dispatch    start|resume|answer|cancel|status [--adapter ID] [--route R] [--mcp-inventory -|--mcp-inventory-file F|--mcp-none] [--op ID --results -] ... [--json]
```

- **Unified by default (`--prefix rn-`); pinned optional**:
  - `renacimiento install` (no `--adapter`) performs a **unified install** (`installMode: "unified"`, default `--prefix rn-` per Locked Q2, explicitly supporting `--prefix ""`): one immutable bundle containing all non-`_` `adapters/*/` + 59 thin entries (58 portable skills + 1 unified `rn-setup`).
  - `renacimiento install --adapter ID [--prefix P]` performs a **pinned install** (`installMode: "pinned"`): emits 59 entries (`<prefix><skill>` + canonical `<prefix>setup`, fixing B18) statically bound to `ID`. Unified and pinned installs coexist safely across distinct prefixes; docs include clear instructions for retiring legacy `se-*`/`octopus-*` installs.
- **Lazy adapter loading**: `discoverManifests(root)` validates `adapters/*/adapter.json` v2 without importing JS; `loadAdapter(root, id, host)` verifies realpath containment, no-symlink, and bundle integrity before importing ONLY the selected adapter (fixing B14). Adapters prefixed with `_` are excluded from unified bundles and user listings.
- **No `--force`, no `--link`**: Refusals list conflicting paths/owners and suggest an alternate `--prefix`. Removing `--link` keeps symlink refusal absolute with zero exceptions.
- **Strict CLI exit codes**:
  - `0`: `OK` / settled **`PASS`** ONLY
  - `1`: Check/execution failure or settled `FAILED` / `CANCELLED` / `DROPPED`
  - `2`: Usage/schema error
  - `3`: `BLOCKED` (gate, host, resolution, trust, or pinned bundle error)
  - `4`: `REFUSED` (ownership, symlink, unignored project target, path grammar, lock)
  - `5`: Install failed & rolled back cleanly
  - `6`: Install recovery required
  - `7`: Settled **`ISSUES`** or **`INCOMPLETE`** (clean transport settlement with non-passing semantic verdict)
  - `10`: `HOST_CALL_PENDING` (journaled MCP relay continuation required)
  - `11`: Running / waiting for wake
  - `12`: `HUMAN_RESPONSE_REQUIRED` (approval checkpoint or human trust confirmation)

### 5.2 Loader-Visibility-Aware Target Discovery, Harness Roots & WSL (`distribution/targets.mjs`)

- Base underlying harness skill-root rules live as data in `distribution/harness-roots.json`, merged additively with optional `harnessRoots` declarations from `adapters/*/adapter.json` v2 (so adding a new ADE after `slice2-core-freeze` can declare a new provider root without editing core!).
- Every discovered target resolves to a typed canonical `Target` record:
  `{ id, installMode, adapterId, hostId, loaderId, profile, scope, namespace, accountRef, canonicalRoot, workerRoot, registrationKind, proof }`.
- **Loader-visibility-aware root selection (no blind duplicate cover)**: Models every detected loader's exact scanned root set (including preexisting roots and recursive scan rules), collapses aliases by realpath/filesystem identity, checks case-folding collisions (macOS/Windows), explicitly minimizes duplicate visible entries across loaders, fails closed on unresolvable ties (`AMBIGUOUS_TARGET`), and reports any irreducible cross-loader duplicates in `doctor` (`DUPLICATE_VISIBILITY_WARNING`). Bundles are always placed **outside** loader-scanned skill directories.
- **Per-filesystem / WSL2 transaction boundaries**:
  - Inside WSL runs as Linux. From Windows, inspects both `wsl.exe --list --all --quiet` and `wsl.exe --list --running --quiet` with `WSL_UTF8=1` to distinguish stopped (`WSL_DISTRO_STOPPED`, never auto-started) from absent (`TARGET_NOT_FOUND`), and executes installation inside the distro via `wsl.exe -d NAME --exec node ...` with its own distro-local bundle.
  - Because Windows and WSL cannot share one atomic rename, each filesystem/distro runs its own independent crash-safe transaction and reports explicit per-target outcomes. Windows `.cmd` shims resolve to real executables or fail closed (`HOST_CLI_SHIM_UNSUPPORTED`).

### 5.3 Immutable Bundle, Ref-Counted Registry, Frontmatter-Preserving Entries & Distribution Modes

Every install stages one **content-addressed immutable bundle** preserving the exact repository directory tree (`skills/`, `docs/guide/`, `README.md`, `LICENSE`, `NOTICE.md`, `shared/`, `contracts/`, `runtime/`, `distribution/`, `cli/`, `bin/`, `adapters/<all-or-pinned>/`, `bundle-manifest.json`), fixing B1 (`300/300` relative links intact **[ran]**).

#### Frontmatter-Preserving Unified Thin `SKILL.md` Entry Contract (Fixes B15, B18)

Every installed thin `SKILL.md` copies **all allowed YAML frontmatter fields verbatim** from `skills/<canonical>/SKILL.md` (preserving `disable-model-invocation: true` across all 58 skills and enforcing `disable-model-invocation: true` on `<prefix>setup`), replacing **only** `name: <prefix><canonicalName>`:

```markdown
---
name: rn-poteto-mode
description: <verbatim description from skills/poteto-mode/SKILL.md>
disable-model-invocation: true
---
<!-- renacimiento-thin-entry schema=2 mode=unified canonical=poteto-mode bundleRevision=<rev> -->
1. Follow `<canonicalCoreRoot>/skills/poteto-mode/SKILL.md`, resolving all relative links, scripts, and sibling skills inside `<canonicalCoreRoot>/skills/`.
2. Pure single-agent steps require no active ADE.
3. Before any delegated dispatch, role routing, host transcript audit, or ADE setup step:
   - If running as a delegated worker, use ONLY the pinned `WorkerContext` supplied in your brief (never re-detect and never inspect coordinator ledgers).
   - If resuming an existing coordinator run, pass `--run <runId>` to `bin/renacimiento.mjs` (never re-detect).
   - Otherwise pass your active MCP server→tools JSON via stdin to:
     `node "<canonicalCoreRoot>/bin/renacimiento.mjs" resolve-ade --mcp-inventory - --json`
     (or `--mcp-none` if zero MCP servers are active, or explicit `--adapter <id>`).
   - Load ONLY `<canonicalCoreRoot>/adapters/<adapterId>/docs/{dispatch,role-config,runtime}.md` and execute host operations through `bin/renacimiento.mjs`.
```

Pinned thin entries (`mode=pinned adapter=<id>`) preserve the identical frontmatter rules with step 3 statically bound to `--adapter <id>`.

#### Ownership, Ref-Counting, Grammar & Crash Recovery (Fixes B2–B6, B16)

- **Strict component grammar**: Validate `--prefix` (`^$|^[a-z0-9][a-z0-9_-]*$`), `--profile` (`^[a-z0-9][a-z0-9_-]*$`), `adapterId`, and `canonicalName` (including manifest defaults) before any `mkdir`; reject path separators, `..`, control chars, casefold collisions, and OS reserved names.
- **Separated immutable payload vs. ref-counted registry**:
  - `<bundleRoot>/<rev>/bundle-manifest.json`: pure content inventory recording every directory, file, SHA-256, and **full supported permission `mode`** (e.g. octal `"0644"`, `"0755"`, `"0700"` — distinguishing `0644` from `0666`, **zero** `prefix`/`profile`/`installId` fields).
  - `<dataRoot>/refs/<rev>/<refId>.json`: transactional references of kind `"install" | "attachment" | "run"`, keyed by full `(targetId, installMode, adapterId, prefix, profile, installId/runId)`. Reinstall over an identical `(targetId, prefix, profile)` upgrades cleanly, cleans removed skill names, and updates refs atomically. Unreferenced bundles are garbage-collected **only** at 0 refs under the shared store lock (retaining the immediately previous unedited generation across upgrades for active pure-skill readers, and refusing GC/deletion if any content or mode was modified).
  - Entry ownership marker v2 (`.renacimiento-owner.json` per entry): `{ schemaVersion: 2, installMode, adapterId, prefix, profile, canonicalName, distributionMode, bundleRevision, installId, entries: { [rel]: { kind: "file" | "dir", sha256?: string, mode: string } } }`.
- **Complete destructive inventory**: Verification and uninstall compare **every** directory, file, symlink, and full supported `mode` inside each owned entry before replacement, GC, or deletion (never skipping `.git`, `node_modules`, or nested marker files). Any unrecorded file, symlink, permission mode change (including `0644` → `0666`), or v1/corrupt marker triggers refusal (`USER_EDITED_TARGET` / `SYMLINK_COLLISION` / `CORRUPT_MARKER`, exit `4`).
- **Honest `active-map.json` scope**: `active-map.json` (stored under `<dataRoot>/state/active-map.json`) is the atomic generation record used by `doctor`, crash recovery, and managed CLI invocations. Because flat-scanning underlying harness loaders read `SKILL.md` directly (and pure skills do not call the CLI), `active-map.json` does not enforce read-time authorization on flat-scanning loaders; instead, per-entry atomicity + immutable content-addressed bundles + ref-counted retention of previous generations guarantee that no reader sees a half-written bundle during upgrade.
- **Per-filesystem crash-safe journaled transactions (`distribution/transaction.mjs`)**: Exclusive store lock → recover prior journal if dead holder → preflight all destinations & full inventory → same-FS staging + fsync → journal `swapping` with backups + recheck before each rename → atomic `refs/` & `active-map.json` update → `doctor` verification → journal `committed` → cleanup.

#### How Unified Installs Compose With All 4 Distribution Modes

| Mode | Scope / Trigger | Bundle Root | Behavior (No Duplicate 59-Entry Copies) |
| --- | --- | --- | --- |
| `pointer_stub` | Default user-scope unified install; pinned SE / `_fixture-dummy` | `<dataRoot>/bundles/<rev>` (outside scanned skill roots) | Installs 59 thin entries into loader-visibility-optimized harness roots; acquires `"install"` ref. |
| `owned_tree` | Unified `--scope project --self-contained`; pinned Octopus | `<project>/.renacimiento/bundles/<rev>` (outside scanned skill roots; **refused with `PROJECT_TARGET_NOT_IGNORED` unless git-ignored!**) | Self-contained bundle inside git-ignored project path; excluded from core external copies and source digests so blinded snapshots are never polluted. |
| `native_plugin` | `--attach orca` on unified install, or pinned Orca | `<dataRoot>/plugins/orca/<rev>` (acquires `"attachment"` ref on shared/pinned bundle) | Adapter-owned driver (`adapters/orca/`) renders valid Orca manifest v2 `orca-plugin.json` (`manifestVersion: 2`, `execution: "trusted-worker"`, `contributes.commands: [doctor, refresh]`, empty skills contribution) + `main.mjs`. Reuses unified 59 entries (never duplicates skills). Prints `orca plugin dev load` for human approval (`INSTALLED_PENDING_APPROVAL`). `--detach orca` removes only the plugin attachment. |
| `server_verified` *(Locked Q3; renamed from `server_registered`)* | `--attach paseo,t3-code` on unified install, or pinned Paseo / T3 | `<dataRoot>/bundles/<rev>` on server host (acquires `"attachment"` ref) | Confirms local server/user match (`SERVER_NOT_LOCAL` otherwise), proves worker-visible readability of the unified (or pinned) skill roots across the server's enabled providers (**unproven required visibility fails closed with `SERVER_VISIBILITY_UNPROVEN` (exit `3`) and writes no registration**), and records `<dataRoot>/registrations/<id>.json` audited by `doctor`. |

---

## 6. Setup Mode & Role Routing

- **Unified `setup` skill entry (`<prefix>setup`, canonical in both unified & pinned modes)**:
  - Preserves `disable-model-invocation: true`. Resolves the active ADE via `--adapter <id>` or `resolve-ade --mcp-inventory -`. If `ADE_UNRESOLVED`, `SESSION_SIGNALS_INCOMPLETE`, or `AMBIGUOUS_ACTIVE_ADE`, lists available adapters and asks the operator to pass `--adapter <id>` explicitly.
  - Uses the universal `runtime/host-op.mjs` exit-10 relay (`--op ID --results -`) so `setup plan` works identically on MCP hosts (Octopus `list_peers`, attached Paseo) and CLI hosts (SE, Orca, T3).
  - Supports `renacimiento setup ade-default --adapter <id> --project <path>` (locked two-phase plan/apply + local-path-scoped trust) for projects on ADEs without session env markers.
- **Whole-document precedence**: `--roles PATH` > trusted project `.renacimiento/roles.<ade>[.<profile>].json` > allowed user default (`~/.config/renacimiento/roles.<ade>[.<profile>].json`, only when `allowUserDefaultRoles: true`; Octopus stays strictly project-only even through unified `rn-setup`). Invalid JSON/schema halts immediately (`INVALID_ROLE_CONFIG`).
- **Local-path-scoped project trust (`runtime/trust.mjs`)**:
  - Trust entries in `<configRoot>/trust.json` key on `{ canonicalProjectPath, repoRootCommitSha?, fileKind: "role_config" | "ade_default", relPath, adapterId, profile, sha256 }` — never `repoRootCommitSha` alone, so trust cannot silently transfer across forks or other clones (worktrees require explicit per-worktree trust).
  - **Two-phase reviewed-byte trust**: `setup trust` (without `--expect`) prints exact path, SHA-256, full reviewed bytes, and `reviewDigest` (covering the full trust tuple + exact file bytes) and exits `12` (`HUMAN_RESPONSE_REQUIRED`). Confirming via `setup trust --expect <reviewDigest>` acquires exclusive locks on both the target file's lock and `trust.json`, re-resolves canonical path and re-hashes the file under lock, rejects drift (`CONFIG_CHANGED`), and atomically persists ONLY the reviewed tuple (with documented disclosure that host-level command approval is the outer security boundary for shell-capable agents).
- **Strict schema & deep trust-ceiling check (fixing B12)**: Rejects unknown keys/cardinalities/binding kinds and rejects any `authority`-class option (`permission`, `allowBypass`, `trustOverride`, `customEndpoint`, credentials) anywhere in the document tree.
- **Live catalogs & option encoding**:
  - Octopus: `list_peers` via exit-10 relay (`modelPolicy: "opaque"`, offers `provider_default` first; user-entered models marked `MODEL_UNVERIFIED`; effort scaling skipped with `BUDGET_NOT_SCALED`).
  - SE: `se chat providers --json` → `--reasoning LEVEL`.
  - Orca: `orca agent models` → `--effort LEVEL` (requires `--model`).
  - Paseo: `list_providers` / `list_models` → `settings.thinkingOptionId` / `--thinking ID`.
  - T3 Code: server capability catalog → structured `options` / `--option ID=VALUE`.
- **Locked two-phase atomic apply**: `setup plan` produces a deterministic diff + `planDigest` covering `(canonicalProjectPath, target, priorDigest, catalogDigest, newBytes)`. `setup apply --plan FILE --expect DIGEST` acquires an exclusive lock over both the target config and `trust.json`, **recomputes and verifies `planDigest` and re-checks the prior digest under lock** (`PLAN_DIGEST_MISMATCH` / `CONFIG_CHANGED` on drift), writes via temp + `fsync` + rename (`0600` for user scope, symlink refused), journals publication, and touches **only** the target config file (plus its trust entry). `verify-*` generation stays completely separate.

---

## 7. Canonical Error & `BLOCKED` Code Catalog (`runtime/codes.mjs`)

Every code maps to `{ status, cliExit, nextAction }`; automated tests enforce zero unregistered and zero unused codes:

| Layer | Codes | CLI Exit |
| --- | --- | :---: |
| **ADE Resolution** | `ADE_UNRESOLVED`, `SESSION_SIGNALS_INCOMPLETE`, `AMBIGUOUS_ACTIVE_ADE`, `ADAPTER_MISMATCH`, `ADAPTER_NOT_FOUND`, `BUNDLE_PIN_UNAVAILABLE` | `3` |
| **Host / Surface** | `HOST_NOT_FOUND`, `HOST_UNAVAILABLE`, `HOST_CAPABILITY_MISSING`, `HOST_VERSION_UNSUPPORTED`, `HOST_AUTHORIZATION_REQUIRED`, `HOST_CLI_SHIM_UNSUPPORTED`, `HOST_EXECUTABLE_UNTRUSTED`, `HOST_SESSION_UNOWNED`, `HOST_RESPONSE_INVALID` | `3` |
| **Gate / Source** | `GATE_UNSATISFIED`, `DURABLE_STORE_UNAVAILABLE`, `CONFINEMENT_UNPROVEN`, `READ_ONLY_UNPROVEN`, `SOURCE_SHAPE_UNSUPPORTED`, `SOURCE_REF_UNPINNABLE`, `SOURCE_DIGEST_MISMATCH`, `DIRTY_TRANSFER_UNSUPPORTED`, `PLACEMENT_UNVERIFIED` | `3` |
| **Dispatch / Blinding** | `REPORT_MISSING` (`1`); `SETTLED_ISSUES` (`7`), `SETTLED_INCOMPLETE` (`7`); `HOST_CALL_PENDING` (`10`); `HUMAN_RESPONSE_REQUIRED` (`12`); `JOURNAL_DIVERGED`, `UNCERTAIN_LAUNCH`, `ADMISSION_MISMATCH`, `MISSING_ROLE_IN_GROUP`, `UNCORRELATED_WAIT`, `ARTIFACT_UNVERIFIED`, `AUDIT_GUARD_VIOLATION`, `RUN_LOCKED`, `BLINDING_TRANSPORT_LEAK`, `BLINDING_CONTAMINATION` (`3`) | `1` / `3` / `7` / `10` / `12` |
| **Roles / Setup** | `INVALID_ROLE_CONFIG`, `EXPLICIT_CONFIG_MISSING`, `TRUST_EXPANSION_FORBIDDEN`, `PROJECT_CONFIG_UNTRUSTED`, `ROLE_OPTION_STALE`, `CONFIG_CHANGED`, `PLAN_DIGEST_MISMATCH`, `CONFIG_PIN_MISMATCH` | `3` |
| **Distribution** | `SERVER_VISIBILITY_UNPROVEN` (`3`); `FOREIGN_COLLISION`, `SYMLINK_COLLISION`, `USER_EDITED_TARGET`, `CORRUPT_MARKER`, `INVALID_NAME_COMPONENT`, `PROJECT_TARGET_NOT_IGNORED`, `AMBIGUOUS_TARGET`, `TARGET_NOT_FOUND`, `SERVER_NOT_LOCAL`, `WSL_DISTRO_STOPPED`, `INSTALL_LOCKED` (`4`); `INSTALL_ERROR` (`5`); `INSTALL_RECOVERY_REQUIRED` (`6`) | `3` / `4` / `5` / `6` |
| **Non-fatal Warnings** | `SCRIPT_RUNTIME_MISSING`, `VISIBILITY_UNKNOWN` (optional diagnostics only, never required `server_verified` checks), `DUPLICATE_VISIBILITY_WARNING`, `BUDGET_NOT_SCALED`, `MODEL_UNVERIFIED`, `INSTALLED_PENDING_APPROVAL`, `ADE_OVERRIDE_CONFLICTS_WITH_SESSION` | `0` |

---

## 8. Phased Implementation Sequence (Verifiable, Dependency-Free Units)

Base gate required green at the end of every unit:
`node scripts/run-tests.mjs && node scripts/verify-adapters.mjs && python3 scripts/verify-harness-free.py`

| Unit | Deliverable | Verification Proof |
| --- | --- | --- |
| **1** | `package.json`, `scripts/run-tests.mjs`, `runtime/codes.mjs`, `contracts/adapter.schema.json` v2 (`detection.rules`, `hostProcessEnv`, `harnessRoots`, `server_verified`), update `runtime/discovery.mjs` & `distribution/runner.mjs` enum to `server_verified`, migrate `adapters/{octopus,se,_fixture-dummy}/adapter.json` to v2, lazy `discoverManifests`/`loadAdapter` (with realpath/no-symlink containment), **`scripts/verify-additive.mjs`** (checks incremental + cumulative frozen paths) | Broken adapter fails isolated on explicit `--adapter` without breaking healthy adapters (B14); schema rejects secret-like env keys & overlapping signatures; `verify-additive.mjs` self-tests pass |
| **2** | Hardened `runtime/dispatch-reducer.mjs` (unique seats, unified admission validator checking native actor/delivery/request, absorbing terminal states for all events, `human_only` & action checks, `SEAT_OBSERVED`, safe early-join quiescence before final audit, total verdicts) | B8, B9, B10, B13 + cross-actor report rejection + early-join audit quiescence + all-cancelled verdict tests pass |
| **3** | `runtime/evidence.mjs`, hardened `runtime/gate.mjs` (`Object.hasOwn`, full dimensions including `write_*`, `freshContext`, `sourceTransfer`, `artifactReturn`, `questionUi`, `approvalGate`, `eventWake`, `periodicScheduler`, `sessionOwnershipProven`, `candidateVisibleSkills`, `skillSuppressionProven`, null `parentVendor`), `verifyAdmission`, `runtime/artifacts.mjs`, hardened `runtime/briefs.mjs` (`WorkerContext`, `control_zero_skills` empty-skill enforcement), `runtime/context.mjs` | B11, B15, B17 pass; `"toString"` blocked; one-negative-dimension test matrix (including `questionUi`/`eventWake`/`sessionOwnershipProven`) passes; `control_zero_skills` rejects `rn-tdd`; accurate per-route coverage table emitted |
| **4** | **Shared store lock & ref-registry primitive (`runtime/refs.mjs`, `<dataRoot>/refs/<rev>/`)**, `runtime/ledger-store.mjs` (full `PinnedRunDomain`, lock + fsync, real `"run"` ref acquisition), `runtime/source.mjs` (external copies excluding ONLY registry-owned install paths + separate staged/unstaged patch apply), **`runtime/trust.mjs`** (local-path-scoped two-phase reviewed-byte trust for roles & `.renacimiento/ade.json` under lock) | Clean & dirty copy digests match with registry-owned dirs excluded while unregistered `.renacimiento-owner.json` beside a source file is NOT excluded; remote absent; fork/clone trust transfer & trust-drift rejected |
| **5** | `runtime/ade-resolver.mjs` (pure declarative Tier 0/1/2 + `--route` + three-valued stdin MCP inventory), **`runtime/host-op.mjs`** (universal exit-10 journaled relay with tagged `run`/`op` `effectKey` and read-only `probeGeneration`), `runtime/host-port.mjs`, `runtime/orchestrator.mjs`, `runtime/report.mjs`, **`bin/renacimiento.mjs` (initial `resolve-ade` & `dispatch` entry point)** + `cli/commands/{resolve-ade,dispatch}.mjs` | Nested-session `SESSION_SIGNALS_INCOMPLETE` & `AMBIGUOUS_ACTIVE_ADE`; `--route` validation; `--adapter` resume pinning without stranding; cross-session replay `ADAPTER_MISMATCH`; two identical ops & same-op continuation pass; fake MCP host settles across separate CLI runs; crash never double-launches |
| **6** | `distribution/bundle.mjs` (immutable payload manifest with full `mode` + consuming Unit 4 `runtime/refs.mjs` ref-counted registry & previous-generation retention), `distribution/transaction.mjs` (per-FS journaled swap, strict component grammar, complete destructive full-mode inventory, `active-map.json` recovery/doctor record, frontmatter parity preserving `disable-model-invocation: true`, canonical `<prefix>setup`), `pointer_stub` & `owned_tree` (requiring git-ignored project target), unified `setup` skill skeleton | 59 unified entries, 0/300 broken links; B1–B6, B16, B18 pass; `0644`→`0666` chmod refused; `SIGKILL` at every rename recovers cleanly; ref-counted bundle survives upgrade/uninstall while run or attachment ref exists; unignored project target refused (`PROJECT_TARGET_NOT_IGNORED`) |
| **7** | `distribution/targets.mjs` (loader-visibility-aware root selection, adapter-contributed roots, per-distro WSL transactions), `distribution/harness-roots.json`, generic attachment orchestration (`native_plugin` & `server_verified` driver hooks with zero Orca code in core, verified via `_fixture-dummy`; required unknown visibility returns `SERVER_VISIBILITY_UNPROVEN` exit `3`), extend `bin/renacimiento.mjs` with `install`, `uninstall`, `doctor`, `verify`, `pack` | B7 passes via `_fixture-dummy`; attachments reuse unified 59 entries without duplication; X/Y loader overlap test passes; casefold/symlink/edit refusal; UTF-16 WSL stopped-vs-absent parsing |
| **8** | Strict `role-config.schema.json`, `runtime/catalog.mjs`, extend `bin/renacimiento.mjs` with `setup` (`cli/commands/setup.mjs`, using universal Unit 5 `host-op.mjs` relay for MCP hosts, locked CAS `plan` → `apply --expect`, two-phase `trust --expect <reviewDigest>`, `ade-default`) | B12 passes; unified `rn-setup` works on fake MCP host via exit-10 relay while keeping Octopus strictly project-only; concurrent `setup apply` & `setup trust` drift checks pass |
| **9** | Real `adapters/octopus/` driver + recorded MCP tool schemas + conformance & fault suite | Full Octopus batch/delivery/wake/uncertain-launch/artifact replay + `resolve-ade --mcp-inventory -` + `setup`/`doctor --host` relay pass |
| **10** | Real `adapters/se/` driver + recorded `se` help fixtures + `hostProcessEnv` + conformance & fault suite; **execute pre-freeze probes P11 & P12** | Real `se team run` flags verified against recorded help; project-local binary refused; 1-seat copy vs multi-seat shared gate passes; P11/P12 settled before freeze |
| — | **Freeze Tag: `slice2-core-freeze`** | Keep `_fixture-dummy` as permanent offline conformance fixture. **Freeze ALL of**: `skills/`, `shared/`, `contracts/`, `runtime/`, `distribution/`, `cli/`, `bin/`, `scripts/`, and existing `adapters/{octopus,se,_fixture-dummy}/`. |
| **11** | `adapters/orca/` (real CLI + declarative env rules + 4-window + `orca-plugin.json` v2 renderer + WSL refresh) | `node scripts/verify-additive.mjs --base slice2-core-freeze --adapter orca` passes (incremental + cumulative frozen check); auto-discovered by `resolve-ade` with zero core edits |
| **12** | `adapters/paseo/` (attached MCP + Tier-0-only external CLI + declarative rules + in-place permission checkpoints + `server_verified` attach) | `verify-additive.mjs --base slice2-core-freeze --adapter paseo` passes; auto-discovered with zero core edits |
| **13** | `adapters/t3-code/` (internal ceiling + Tier-0-only `outside_mcp`/`host_cli` + `Thread <id>` run correlation + exit-2 correlation + `server_verified` attach) | `verify-additive.mjs --base slice2-core-freeze --adapter t3-code` passes; auto-discovered with zero core edits |
| **14** | Docs update (`README.md`, `docs/guide/`, migration guide for retiring old `se-*`/`octopus-*` installs) + opt-in `tests/live/` smoke suite | All links resolve; live smoke results recorded |

---

## 9. Verification & E2E Test Strategy

1. **Recorded-Contract-Backed Fakes (`tests/fakes/<id>/` + `tests/fixtures/hosts/<id>/<version>/`)**:
   - Every fake CLI/MCP server is validated against recorded host help output and tool schemas so fakes cannot drift from real ADEs.
   - `FAKE_FAULT` injects `before-accept`, `after-accept-before-receipt`, `fast-finish`, `malformed-receipt`, `widened-permission`, `wrong-head`, `wrong-actor`, `lost-wake`, `duplicate-wake`. Primary crash invariant: **zero duplicate launches per seat**, and a wrong-root/widened fake receives **zero substantive prompt bytes**.
2. **Core Conformance & E2E Matrix (30 CI-safe deterministic scenarios, zero network/credentials)**:
   - **Runtime ADE Resolution, Relay & Pinning (9 scenarios)**:
     1. Zero active ADEs (`--mcp-none`): pure single-agent skill succeeds; delegated op / `setup` / `doctor --host` returns `ADE_UNRESOLVED` (exit `3`) without sniffing `PATH` binaries.
     2. Nested session with missing `--mcp-inventory` (`unreported`) + Orca env returns `SESSION_SIGNALS_INCOMPLETE` (exit `3`), never silently binding Orca.
     3. Structured `--mcp-inventory -` binds Octopus or Paseo via server-qualified signature (shared `delegate_task` never collides) without importing any other adapter's JS.
     4. Nested conflict (`ORCA_CLI_COMMAND` + Octopus MCP) returns `AMBIGUOUS_ACTIVE_ADE` (exit `3`); explicit `--adapter` breaks the tie with `ADE_OVERRIDE_CONFLICTS_WITH_SESSION`; Tier 0 enforces `--adapter` > pinned > `RENACIMIENTO_ADE`; unknown ID returns `ADAPTER_NOT_FOUND`.
     5. Resume pinning: run started with `--adapter se` inside an Orca terminal resumes cleanly (warning only, never stranded); contradictory `--adapter` or T3 cross-session replay fails closed (`ADAPTER_MISMATCH`); `status` works offline; `cancel` succeeds.
     6. Universal exit-10 relay works across `dispatch`, `setup plan`, and `doctor --host` on fake Octopus MCP host, persisting `opId` intent before the first call and rejecting tampered/replayed continuations.
     7. Local-path-scoped trust: untrusted `.renacimiento/ade.json` returns `PROJECT_CONFIG_UNTRUSTED`; trusted default applies only at 0 live signals and never transfers to a fork/clone sharing the same root commit SHA.
     8. Project-local host binary (`ORCA_CLI_COMMAND` inside repo) refused (`HOST_EXECUTABLE_UNTRUSTED`); `outside_mcp` refuses Tier-1 auto-bind.
     9. Unified install (`59` entries, `rn-` default, verbatim `disable-model-invocation: true`, canonical `rn-setup`) + `--attach orca,paseo,t3-code` emits zero duplicate entries, keeps `0/300` broken links, survives upgrade/uninstall while a live run holds a `"run"` ref, and coexists with pinned `--adapter octopus --prefix oct-` (`oct-setup`).
   - **Dispatch, Gate, Blinding, Distribution & Setup (21 scenarios)**:
     - `evaluateOperationGate` rejects `"toString"` + one-negative-dimension suite (`write_*`, `freshContext`, `sourceTransfer`, `artifactReturn`, `questionUi`, `approvalGate`, `eventWake`, `periodicScheduler`, `sessionOwnershipProven`, null `parentVendor`); `SEAT_REPORT` with wrong `taskId` rejected & terminal seat absorbs `HOST_REQUEST_OPENED`; `any`/`milestone` early join proves worker quiescence before final audit + all-cancelled settles `CANCELLED` (exit `1`); settled `ISSUES` / `INCOMPLETE` exit `7` (not `0`); `control_zero_skills` rejects even `rn-tdd` (`BLINDING_CONTAMINATION`) and `candidateVisibleSkills` unknown blocks; unignored `--scope project --self-contained` refused (`PROJECT_TARGET_NOT_IGNORED`), registry-owned dirs excluded from external copies while an unregistered `.renacimiento-owner.json` beside a non-ignored source file is NOT excluded; `WorkerContext` contains zero coordinator/ledger paths; crash before/after every journal write + two identical `opId` relays + same-op continuation; lost receipt with fast finish (`found` vs `BLOCKED`); widened permission / wrong `HEAD` (`ADMISSION_MISMATCH`); host exit 0 without report block (`REPORT_MISSING`, exit `1`); `human_only` & Paseo coordinator-deny-only enforcement; Octopus delivery rotation & stale report drop; SE 7-of-8 missing role & `hostProcessEnv` passthrough; Orca 6-seat 4-slot queue & pre-`taskId` loss; T3 stale exit-2 (`UNCORRELATED_WAIT`), `--route` selection, & killed CLI `Thread <id>` run correlation; audited phase caller mutation (`AUDIT_GUARD_VIOLATION`); `SIGKILL` at every install rename + path-bearing `--prefix`/`--profile` + `0644`→`0666` mode edit + nested `.git` in owned entry refused; required `server_verified` unknown visibility returns `SERVER_VISIBILITY_UNPROVEN` (exit `3`); X/Y loader overlap check & UTF-16 WSL stopped-vs-absent listing; locked concurrent `setup apply` & `setup trust --expect` drift checks; `verify-additive.mjs` negative tests (rejects edits to `bin/`/`scripts/`/sibling adapters/symlink imports).
3. **Opt-In Live Smoke (`RENACIMIENTO_LIVE=<id>`)**:
   - Level 0 (probe & record version/tools/flags/env vars), Level 1 (1-seat real write/report/wake on disposable temp repo), Level 2 (2-seat discarded-receipt recovery to settle Section 10 probes). A single-seat smoke enables ONLY the capabilities it directly proves; adapters ship marked `experimental` in `doctor` until Level 1 passes on a recorded host version.

---

## 10. Locked Owner Decisions & Live Probes `[open]`

### Locked Owner Decisions (Confirmed Before Unit 1)
- **Q1 (Day-1 operation scope)**: **Locked — Fail-closed.** Keep strict fail-closed gates (do not relax `swarm.readonly_slice`); recompute and publish exact per-route coverage counts in `doctor --host` after Unit 3 fixes B11.
- **Q2 (Default unified prefix)**: **Locked — `--prefix rn-`.** Default unified install emits `rn-poteto-mode`, `rn-setup`, etc., avoiding collisions with generic skill packs; explicit `--prefix ""` remains fully supported through the same code path, and docs include a migration guide for retiring legacy `se-*` / `octopus-*` installs.
- **Q3 (`server_verified` naming)**: **Locked — Renamed to `server_verified`** in Unit 1 (before `slice2-core-freeze`), synchronized across [multi-ade.md](./multi-ade.md), `contracts/adapter.schema.json` v2, and `scripts/verify-adapters.mjs`.
- **Q4 (Delegation with zero active ADEs)**: **Locked — Fail-closed (`ADE_UNRESOLVED`).** Pure single-agent skills execute normally with zero ADEs; delegated and role-routed operations fail closed with `ADE_UNRESOLVED` (no silent downgrade to harness-native subagents).

### Live Probes (P11–P12 Before `slice2-core-freeze`; P1–P10 During Units 9–14; Treated as `unknown` / `BLOCKED` Until Settled)

> Detailed host evidence, recorded commands, and driver calibrations from the 2026-12-23 macOS live probe run are documented in [live-probes.md](./live-probes.md).

- **P11 *(before `slice2-core-freeze`)* `[PARTIAL — macOS AGY settled]`:** Exact root directories read by each underlying loader, whether loaders recurse into hidden subdirectories, and live flat/recursive loader behavior across upgrade/rollback and aliases (may affect frozen `distribution/harness-roots.json`). Observed macOS AGY loads both `~/.agents/skills` and `~/.gemini/config/skills`; see [live-probes.md](./live-probes.md).
- **P12 *(before `slice2-core-freeze`)* `[SETTLED — macOS AGY]`:** Whether sandboxed harnesses can write to external run/op storage (`${XDG_STATE_HOME}` / `%LOCALAPPDATA%`; may affect frozen `runtime/ledger-store.mjs`). Verified `~/.local/state`, `~/.local/share`, and `~/.config` are writable from the sandboxed macOS AGY session.
- **P1 `[SETTLED — Level 0 live]`**: Octopus lost-receipt correlation boundaries (`await_events(after_seq)` bounded/global inbox may support `found` but cannot prove `proven_absent`) and post-delivery-rotation report recovery. Live schema & `await_events` execution confirmed; driver calibrated.
- **P2 `[NOT_INSTALLED_ON_HOST]`**: Orca pre-`taskId` and post-`taskId` (`dispatch-show`) lost-receipt recovery boundaries.
- **P3 `[SETTLED — Live SE api=46 in-process; restart documented]`**: SE `--idempotency-key` retention across completion and restarts. Live SE proved `idempotent_replay: true` both while active and after terminal cancel, plus `idempotency_conflict` on role mismatch; restart non-resumption is documented in `se team --help`, so launch stays `unkeyed` with `se team list --worktree <realpath>` reconciliation.
- **P4 `[SETTLED — Live SE api=46 envelopes calibrated]`**: Exact JSON envelopes of live `se team run`, `team status`, `team list`, `team cancel`, `agent stop`, `chat providers`, and `layout capabilities` captured in `tests/fixtures/hosts/se/v1/live-probe-shapes.json`; driver and fake calibrated.
- **P5 `[NOT_INSTALLED_ON_HOST]`**: T3 CLI exit-2 owning `runId` visibility, internal `keyScope` retention across provider session restarts, and `outside_mcp` placement proof.
- **P6 `[NOT_INSTALLED_ON_HOST]`**: Orca trusted-worker plugin spawning bundled CLI across Windows → WSL and plugin approval UX.
- **P7 `[SETTLED — Live Octopus snapshot]`**: Octopus materialized snapshot staged vs. unstaged index preservation on dirty trees. Live clean + dirty `prepare_source_snapshot` runs verified distinct `staged_patch_sha256`, `unstaged_patch_sha256`, and `untracked_file_count`; driver calibrated.
- **P8 `[PARTIAL — Octopus GUI ACP & SE settled; Orca/Paseo/T3 not installed]`**: Live ADE × harness × surface matrix of non-secret session env vars (confirmed 0 `OCTOPUS_*` env vars in Octopus GUI ACP; live SE `SUPER_ENGINEERING_*` env-key matrix captured and wired into `adapters/se/adapter.json:hostProcessEnv`).
- **P9 `[PARTIAL — Fail-closed confirmed on Octopus]`**: Whether each underlying harness/ADE can suppress user-scope unified skills for a single blinded candidate (determines whether `eval` / `no-prose` Condition C can run alongside a user-scope unified install) plus raw file-open transcript availability.
- **P10 `[SETTLED — Live SE api=46]`**: `se team ... --worktree` requires canonical `realpath` of a registered live workspace/worktree (`not_found` for unregistered linked worktrees, unregistered external clones, or macOS `/tmp` symlinks); `se worktree open` attaches a linked worktree to the same workspace while `se workspace open` registers an external clone as a separate workspace. Multi-seat independent placement remains blocked on a single `se team run`.
