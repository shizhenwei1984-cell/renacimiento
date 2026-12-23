# Multi-ADE Adaptation Architecture (v2.1)

This document defines the lowest-coupling architecture for adapting `renacimiento`'s portable skills (`skills/`) to multiple Agent Development Environments (**ADEs**)—multi-harness orchestrators such as **Super Engineering (SE)**, **Orca**, **Paseo**, **T3 Code**, and **Octopus** that coordinate underlying coding harnesses (different CLI/ACP agents and providers).

This v2.1 specification incorporates all Round 1 (`C1`–`C2`, `H1`–`H7`, `M1`) and Round 2 (5 blocking contract refinements covering preventive confinement, crash-safe correlation, group launch, correlated host requests, and blinded kickoff precedence) findings from independent architecture reviews before Slice 1 code is written.

---

## 1. Goals and Non-Negotiable Invariants

### Goals
- Keep `skills/` (58 skills, 22 playbooks) 100% pure, readable Agent Skills Markdown with zero host tool names, zero model slugs, zero template syntax, and zero `rewrites.json`.
- Make adding ADE `#N` purely additive: create one self-contained directory under `adapters/<ade>/` with **zero edits** to `skills/`, `contracts/`, `runtime/`, `distribution/`, or any other `adapters/<other>/`.
- Share the hard, bug-prone orchestration machinery once (deterministic dispatch settlement reducer, runtime capability gate, typed role resolver, brief builders, distribution safety primitives) while letting each ADE supply its own real transport, role-probe, and distribution drivers.

### Architectural Invariants
1. **Unidirectional dependency**: `adapters/<ade>/` depends on `contracts/`, `runtime/`, `distribution/`, `shared/`, and `skills/`. `skills/` never references any adapter; `adapters/A` never references `adapters/B`; there is **no central `switch (ade)`** anywhere in shared code.
2. **Directory-discovered adapters**: Shared tooling discovers adapters dynamically from `adapters/*/adapter.json`.
3. **Executable contracts where prose fails**: Settlement tracking, receipt reconciliation, idempotency, placement proof, and distribution safety live in deterministic stdlib code (Node 20+ ESM, zero npm dependencies), not prose instructions.
4. **Fail-closed on missing proof**: Unknown runtime capability, invalid config, unverified isolation, mismatched effective permissions, or contaminated blinding halts with explicit `BLOCKED`. Never silently widen permissions, downgrade required independent placement to shared, or switch to an unauthorized transport.
5. **Strict state ownership**: User role configs live outside `renacimiento`; ephemeral dispatch ledgers live in host-permitted run storage; generated/installed trees live strictly in target installation locations (never committed to git).

---

## 2. Layered Topology

```mermaid
flowchart TD
    subgraph L1["Layer 1: Portable Core & Contracts"]
        Skills["skills/ (58 pure skills, 22 playbooks)"]
        Shared["shared/ (readonly_guard, digest helpers)"]
        Contracts["contracts/ (operations.json, schemas)"]
    end

    subgraph L2["Layer 2: Shared Deterministic Runtime & Distribution Primitives"]
        Gate["runtime/gate/ (live capability & trust evaluator)"]
        Reducer["runtime/dispatch/ (deterministic settlement reducer + ledger)"]
        Roles["runtime/roles/ (typed role resolver + budget scaler)"]
        Briefs["runtime/briefs/ (coordinator / worker / blinded-candidate)"]
        Dist["distribution/ (inventory, hashing, collision checks, staging, rollback)"]
    end

    subgraph L3["Layer 3: Self-Contained Per-ADE Adapters (Directory-Discovered)"]
        SE["adapters/se/"]
        Orca["adapters/orca/"]
        Oct["adapters/octopus/"]
        Paseo["adapters/paseo/"]
        T3["adapters/t3-code/"]
    end

    Contracts --> Gate & Reducer & Roles & Dist
    Skills --> Briefs & Dist
    Shared --> Reducer
    SE & Orca & Oct & Paseo & T3 --> Gate & Reducer & Roles & Briefs & Dist
```

### Target Repository Layout (Additive Only)

```text
renacimiento/
├── skills/                             # Unchanged pure core (guarded by verify-harness-free.py)
├── shared/                             # Cross-ADE executable helpers (e.g. readonly_guard.py)
├── contracts/
│   ├── operations.json                 # Versioned per-operation capability & fallback requirements
│   ├── adapter.schema.json             # Schema for adapters/<ade>/adapter.json
│   └── role-config.schema.json         # Schema for versioned user/project role configs
├── runtime/                            # Zero-dependency Node 20+ ESM shared engine
│   ├── context.mjs                     # EntryContext binding & transitive cross-skill resolver
│   ├── gate.mjs                        # Evaluates operation requirements against live ProbeEvidence
│   ├── roles.mjs                       # Whole-doc config loader, precedence, budget, vendor checks
│   ├── dispatch-reducer.mjs            # Pure deterministic reducer + durable ledger store contract
│   └── briefs.mjs                      # Coordinator, Worker, and Blinded-Candidate brief builders
├── distribution/                       # Shared safe installation primitives
│   ├── inventory.mjs                   # Canonical skill + bundled script + referenced doc manifest
│   ├── safety.mjs                      # Ownership markers, collision/symlink/edit refusal, staging/rollback
│   └── runner.mjs                      # Dispatches to adapter's DistributionDriver
├── adapters/
│   └── <ade>/                          # One self-contained directory per ADE (no fixed 5-file cap)
│       ├── adapter.json                # Declarative manifest + driver entrypoints + extension data
│       ├── driver.mjs                  # DispatchDriver + RuntimeProbe + RoleOptionMapper + DistributionDriver
│       ├── docs/                       # Adapter-local operational notes loaded lazily when needed
│       │   ├── dispatch.md
│       │   ├── role-config.md
│       │   └── runtime.md
│       └── skills/
│           └── setup/SKILL.md          # Preview + atomic config-only setup skill
└── scripts/
    ├── verify-harness-free.py          # Existing core purity guardrail
    └── verify-adapters.mjs             # Contract, graph, installed-tree & replay-fixture verifier
```

---

## 3. Resolution of Round 1 Critical & High Findings

### 3.1 Orthogonal Authority, Placement, Confinement, and Source Identity (`C1`)

Permission, workspace placement, preventive confinement, and source-tree identity are modeled as **four distinct facts** in every dispatch request and acceptance receipt. Crucially, **verified placement (a materialized snapshot or distinct directory) is NOT preventive confinement**, and **post-hoc detection (`dual_layer_guard`) is NOT preventive enforcement**:

```ts
type AuthoritySpec = {
  mode: "read_only_enforced" | "read_only_audited" | "write_isolated" | "write_shared";
  /** Hard read-only/confinement MUST be prevented before releasing work; audit-only guards only satisfy read_only_audited */
  enforcement: "preventive_before_release" | "audit_post_check";
  recursion: "forbidden" | "authorized_same_contract";
};

type PlacementSpec = {
  mode: "shared" | "independent_worktree" | "independent_copy" | "verified_snapshot";
  /** Distinguishes verified initial placement from host-enforced runtime confinement */
  placementProof: "snapshot_materialized" | "distinct_worktree_receipt" | "none";
  confinementRequired: "preventive_host_enforced" | "none";
};

type SourceIdentity = {
  gitRoot: string;
  headSha: string;
  scope: "clean_head" | "dirty_working_tree";
  /** SHA-256 over tracked diff, staged index, and scoped non-ignored untracked files/symlinks/modes */
  sourceDigest: string;
  snapshotId?: string;
};
```

**Three-stage enforcement gate (mandatory before work is trusted):**
1. **Pre-launch preventive gate**: Compare the operation's required `AuthoritySpec`, `PlacementSpec`, and `SourceIdentity` against live `ProbeEvidence` **before releasing any prompt to the worker**.
   - `read_only_enforced` and `confinementRequired: "preventive_host_enforced"` require host-level preventive enforcement **proven prior to work release** (e.g. `isolation_enforced === true` plus host-enforced read-only sandbox). A materialized snapshot whose receipt reports `isolation_enforced: false` proves *initial placement only*, NOT confinement, and MUST return `BLOCKED` for confinement-requiring operations.
   - `audit_post_check` (e.g. `shared/readonly_guard.py` pre/post snapshot over HEAD, index, tracked modes/symlinks, semantic diff, and non-ignored untracked files) is **detection, not prevention**—a worker could mutate and restore tracked files mid-run or write gitignored files undetected. It is permitted **only** for operations explicitly typed `read_only_audited`, never for hard `read_only_enforced` boundaries.
   - Where a host starts a session before returning a receipt, the driver MUST NOT release substantive work until effective enforcement and placement are verified (or must treat unverified launch as an explicit `BLOCKED` policy failure).
2. **Acceptance receipt check**: Inspect the driver's returned receipt before marking a seat `accepted`. Verify effective permission matches requested `AuthoritySpec` (reject silent downgrade or silent permission widening) and effective root/worktree/snapshot + `isolation_enforced` match `PlacementSpec`.
3. **Worker first-step self-check**: Before any edit or substantive review, required-independent workers verify via read-only checks that their actual cwd/git root is distinct from the caller root, matches `headSha` + `sourceDigest` (and `snapshotId` if present), and has the expected writability. Any mismatch terminates immediately with `outcome: "blocked"` and placement evidence.

**Prohibitions**: Never silently widen permissions, never downgrade required independent placement or confinement to `shared` / best-effort, and never fall back to a different transport when the active surface lacks a required guarantee.

---

### 3.2 Shared Deterministic Dispatch Reducer & Durable Ledger (`C2`)

Prose cannot guarantee batch settlement, deduplication, or crash recovery. `runtime/dispatch-reducer.mjs` implements a pure deterministic state machine:

```ts
reduce(state: PhaseLedger, event: DispatchEvent): {
  nextState: PhaseLedger;
  effects: DriverEffect[];
}
```

#### Durable Persistence & Crash-Safe Correlation Ordering
1. **Persist per-effect intent before any I/O**: Before invoking any driver effect, atomically persist the state transition in `PhaseLedger` with a stable **`effectKey`**, **`requestDigest`** (hash of canonicalized launch payload), `phaseId`, `operationId`, `requiredSeats`, `joinPolicy`, `requestedBindings`, `sourceIdentity`, and seat `planned` / `launching` entries into host-permitted durable storage.
   - If the active host permits **no durable storage**, the gate restricts execution to non-resumable single-turn tasks and marks resumable/multi-wave workflows `BLOCKED`.
   - Commit incoming receipts and consumed event IDs **atomically** in one ledger write so a crash between receipt and acknowledgment never leaves half-applied state.
2. **Track identity layers independently**:
   - `seatId` (logical seat in phase denominator—never silently deleted on mismatch or failure)
   - `attemptId` (monotonically incremented per authorized respawn, e.g. swarm's single evidence retry)
   - `effectKey` + `requestDigest` (caller-owned pre-I/O correlation handle)
   - `taskId` / `sessionId` / `threadId` (driver-issued native handles once admitted)
   - `activeDeliveryId` (exact open turn/delivery handle; rotated **only** when the transport issues a new turn/delivery)
   - `pendingRequest`: explicit correlated host wait `{ kind: "question" | "permission" | "approval", ownerRunId, ownerSeatId, nativeRequestId, permittedResponder: "coordinator" | "human_only" } | null`
   - `wakeState`: tracked independently as `{ status: "none" | "armed" | "delivered" | "failed" | "ambiguous", deliveryRef? }`
3. **Typed terminal verdicts separated from transport settlement**:
   - Transport settlement (`agreed`) means only that a valid terminal report was recorded for the current `activeDeliveryId`.
   - Semantic verdict is an explicit separate field: `PASS` | `ISSUES` | `BLOCKED` | `FAILED` | `CANCELLED` | `DROPPED`.
   - The reducer **never** infers `PASS` from process idle, wake delivery, or transport `agreed` (`ISSUES` also settles cleanly with `agreed`).
4. **Failure & edge-case transitions handled deterministically**:
   - **Ambiguous launch (crash/timeout after send before receipt)**: The ledger has `effectKey` + `requestDigest` but no native `taskId`. Because some hosts (e.g. Octopus `dedup_key`) only deduplicate *unfinished* tasks, blindly replaying after a fast completion would launch a duplicate! Therefore:
     - First run `driver.reconcileUncertainEffect(effectKey, requestDigest)` **only** when the host supports durable correlation covering both in-flight and already-completed runs.
     - If the host cannot durably prove whether the prior send completed or never landed, **never replay automatically**—mark the seat `BLOCKED` (preserving the denominator) with exact uncertain-launch evidence for operator decision.
   - **Scoped deduplication & stale-event rejection**: Scope report/event dedup strictly to **`(nativeActorOrTaskId, channelOrTool, reportKey)`** (never a bare `reportKey` alone, so identical keys from two different workers never collide or drop a valid report). Reject reports targeting a closed `activeDeliveryId` or superseded `attemptId`.
   - **Partial admission**: if a required seat fails admission or fails receipt validation, preserve the full denominator, cancel accepted seats if supported or seal only as a clearly labeled reduced recovery phase, and return `BLOCKED` unless the user explicitly approves a reduced denominator.
   - **Correlated host wait / input interruption**: transitions seat `running -> awaiting_input` (nonterminal; does not settle the phase) with a typed `pendingRequest`. Before answering, verify `(ownerRunId, ownerSeatId, nativeRequestId)` and `permittedResponder`; block or escalate any ambiguous, foreign, or earlier-run pending request (never blindly answer an uncorrelated CLI exit-2 wait). Rotate `activeDeliveryId` only when the transport creates a new delivery/turn (in-place checkpoints such as Paseo permission responses preserve the existing subscription/turn).
   - **Swarm coverage & evidence retry**: enforces required slice coverage vs declared race rule (`first_pass` | `rank_all` | `best_of`); allows at most one respawn (`attemptId = 2`) when a worker omits required SHAs/method; a second miss records an explicit `gap` (never counted as `PASS`).
   - **Failed or ambiguous wake**: never reseals an already-sealed phase; switches to bounded exact-ID reconciliation via `driver.reconcile(acceptedIds)`.

---

### 3.3 Unified Entry Context Binding & Transitive Skill Resolution (`H1`)

The static `12 seam / 46 pure` stub split is **removed**. Raw markdown links and named skill references (`teach -> how`, `figure-it-out -> architect -> arena`, `figure-it-out -> show-me-your-work`, `no-prose -> ../poteto-mode/playbooks/eval.md`) cross any static partition.

- **Every public entry binds one immutable `EntryContext`** (in Slice 2 unified installs, thin entries carry an immutable `InstallContext` pointing to `canonicalCoreRoot` and resolve the concrete `EntryContext` lazily at runtime via `runtime/ade-resolver.mjs`, pinning it into `ledger.json` for resumes and into `WorkerContext` for delegated workers; see [slice2-design.md](./slice2-design.md)):
  ```ts
  type EntryContext = {
    adapterId: string;
    adapterVersion: string;
    bundleRevision: string;
    canonicalCoreRoot: string; // resolved root containing skills/, shared/, contracts/
    roleConfigRef: string | null;
    distributionMode: string;
  };
  ```
- **Transitive resolution inside the bound root**: Any named skill call or relative path inside a workflow resolves relative to `canonicalCoreRoot` while preserving the same `EntryContext`. Relative script paths (e.g. `skills/statechart/scripts/statechart`) and doc links (e.g. `skills/poteto-help/SKILL.md -> ../../README.md`) remain valid because the canonical root preserves the repository directory tree.
- **Lazy loading of heavy adapter docs**: Public entry bindings carry only the compact `EntryContext` pointer. Heavy `dispatch.md`, `role-config.md`, and driver logic load only when an operation actually enters delegation, role resolution, or host I/O.
- **Rebind on resume and child entry**: Resumed sessions and delegated child workers rebind `EntryContext` from the persisted run ledger or explicit worker launch context—never by inferring host presence from a slash-command prefix. Unresolved routes fail closed with `BLOCKED`.
- **Static + transitive graph test**: `scripts/verify-adapters.mjs` parses all markdown links and named skill references across all 58 skills and 22 playbooks and asserts that every reachable skill/playbook resolves inside `canonicalCoreRoot` without breaking out of the active `EntryContext`.

---

### 3.4 Real Per-ADE Transport Drivers (`H2`)

Each ADE adapter implements a real `DispatchDriver` module (`adapters/<ade>/driver.mjs`) that translates reducer `DriverEffect`s into that ADE's native transport and normalizes ADE responses back into typed `DispatchEvent`s.

```ts
interface DispatchDriver {
  readonly id: string;
  probeRuntime(ctx: ProbeRequest): Promise<ProbeEvidence>;
  prepareSource(req: SourcePrepRequest): Promise<SourcePrepReceipt>;
  openPhase?(phase: PhaseOpenEffect): Promise<PhaseOpenReceipt>;
  /** Submits an ordered seat group in one effect so single-command team ADEs (e.g. SE) never split or stall */
  launchGroup(req: GroupLaunchEffect): Promise<GroupLaunchReceipt>;
  sealPhase?(phase: PhaseSealEffect): Promise<PhaseSealReceipt>;
  respondToRequest(req: CorrelatedRequestEffect): Promise<RequestResponseReceipt>;
  cancelSeat(req: CancelSeatEffect): Promise<CancelReceipt>;
  reconcile(req: ReconcileEffect): Promise<DispatchEvent[]>;
  reconcileUncertainEffect?(req: UncertainEffectQuery): Promise<UncertainEffectResult>;
  collectArtifacts(req: ArtifactCollectEffect): Promise<ArtifactReceipt>;
}
```

**How heterogeneous ADE transports fit without lowest-common-denominator loss:**
- **Octopus**: maps `openPhase` → `batch_open`, `launchGroup` → iterating `orderedSeats` via `delegate_task`, `sealPhase` → `batch_seal`; enforces current `activeDeliveryId`, handles distinct `needs_input` notice vs settlement wake (rotating `activeDeliveryId` on reply), and recovers failed/ambiguous wake delivery via exact-ID `read_session`/`await_events(timeout=0)` reconciliation.
- **Super Engineering (SE)**: maps `launchGroup(orderedSeats)` to a **single `se team` / `se layout` submission** (idempotency key supplied, replay safety `unkeyed` until live probe P3 proves caller-scoped post-completion retention) for 1–8 roles with scoped flags and report-file collection when seats share a workspace (`placement: "shared"`), returning per-seat admissions (preserving any missing/rejected role in the denominator without shrinking it), plus external sandbox copies and `shared/readonly_guard.py` for `read_only_audited` operations. Because a single `se team run` binds one `--worktree`, multi-seat independent placement requires either one single-seat submission (key supplied, replay `unkeyed` until P3) per verified independent worktree/copy (with per-run wake correlation tracked in the reducer, pending live probe P10) or failing closed with `PLACEMENT_UNVERIFIED`—never prompt-only `cd`.
- **Orca**: maps `launchGroup` onto Orca `Run` windows (respecting Orca's 4-concurrent window, feeding per-worker wake events into the reducer's join gate, child worktree placement, and Orca transcript lookup).
- **Paseo**: distinguishes MCP attached children (defaulting to caller workspace and subscription) from external launch; models permission checkpoints as correlated `PendingHostRequest` carrying `{ ownerSeatId, nativeRequestId }` while preserving the existing subscription without forcing turn rotation.
- **T3 Code**: distinguishes internal delegation (inheriting caller permission ceiling) from external launch (separate request recovery); treats CLI wait exit code `2` strictly as a correlated wait signal—verifying that the pending request belongs to the active `ownerRunId`/`ownerSeatId` before responding, and blocking stale earlier-run requests.

**Transport rule**: Select the driver strictly from live active-surface evidence (`probeRuntime`). Never silently fall back to an unrelated transport, and never emulate aggregate wake with arbitrary sleep/poll loops.

---

### 3.5 Per-Operation Capability Requirements vs. Live Evidence (`H3`)

The static 8-item global grading table is **replaced** by two decoupled artifacts:

1. **`contracts/operations.json` (versioned)**: declares, per workflow operation, exact required guarantees and allowed per-workflow fallbacks across orthogonal dimensions:
   - `lifecycle`: `"single_turn"` | `"resumable_ledger"` | `"parallel_fanout"`
   - `authority`: `"read_only_enforced"` (preventive before release) | `"read_only_audited"` (post-check guard allowed) | `"write_isolated"` | `"write_shared"`
   - `placement`: `"shared"` | `"independent_placed"` (verified initial copy/snapshot) | `"independent_confined"` (preventive confinement proven before release) | `"blinded_sanitized"`
   - `sourceTransfer`: `"none"` | `"clean_head"` | `"dirty_working_tree_verified"`
   - `artifactReturn`: `"inline_report"` | `"file_artifacts"` | `"git_branch_patch"`
   - `freshContext`: `"required"` | `"optional"`
   - `vendorIndependence`: `"required"` (e.g. `eval` subjective judge) | `"preferred_disclose_skip"` (e.g. `arena` cross-judge) | `"none"`
   - `questionUi` (separated from `approvalGate`)
   - `eventWake` (separated from `periodicScheduler`)
   - `transcripts`: `"raw_file_open_audit"` (required by `no-prose:38`) | `"scoped_transcript_or_qualified_fallback"` (permitted by `eval:22` and `recall:15-21`) | `"none"`
   - (`checklist` is dropped as a host capability because local reply checklists always work; `skillPaths` moves strictly into `DistributionDriver`.)
2. **Live `ProbeEvidence`**: produced at runtime by `driver.probeRuntime()` and keyed by `(adapterId, adapterVersion, caller, host, providerInstance, workspace, policy)`.
3. **Evaluation rule**: `runtime/gate.mjs` evaluates `operation.requires` against `ProbeEvidence`. Any required guarantee whose live evidence is `unknown` or `false` fails closed with `BLOCKED`—unless `operations.json` declares an explicit fallback for that exact workflow operation, in which case the fallback is recorded and disclosed.

---

### 3.6 Typed Role Intent, Options, Budget Scaling & Vendor Verification (`H4`)

`runtime/roles.mjs` owns typed role resolution, validation, and execution-plan generation. Adapters supply live advertised provider catalogs and option encoders.

```ts
type RoleTarget = {
  host?: string;
  peer: string;
  providerInstance?: string;
};

type RoleBinding =
  | { kind: "explicit"; target: RoleTarget; model: string; options?: Record<string, unknown> }
  | { kind: "provider_default"; target: RoleTarget; options?: Record<string, unknown> }
  | { kind: "inherit_parent" };

type RoleEntry =
  | { cardinality: "scalar"; binding: RoleBinding; budgetFixed?: boolean }
  | { cardinality: "seat_list"; seats: RoleBinding[] }          // spawn N seats in order (arenaRunners, interrogateReviewers)
  | { cardinality: "preference_pool"; pool: RoleBinding[] };    // pick 1 valid seat in order (arenaCrossJudgePool)
```

- **Opaque models & adapter-typed options**: Core never parses model-id substrings to guess effort or vendor. Each adapter maps `options` to its native CLI/API parameters (e.g. SE `--reasoning`, Orca `--effort`, embedded model variants, Paseo `thinkingOptionId`, T3 provider options) and validates against live advertised choices.
- **`requested` vs `effective`**: Every dispatch records both the resolved `requestedBinding` and the `effectiveBinding` observed from launch receipt/probe, revalidating availability at launch time (stale static configs fail closed or report unverified per policy).
- **Single-pass baseline budget scaling**: Budget (`large` | `medium` | `small`) scales **once** from each explicit role's baseline over that provider's advertised effort ladder; fixed manual roles (e.g. `commentReview`) are never budget-scaled.
- **Verified vendor independence**: Cross-vendor checks compare actual verified vendor/family metadata from live provider evidence—never guessed from peer alias names. `inherit_parent` entries require live parent-model evidence and are never eligible for cross-vendor judging.

---

### 3.7 Installation Scope vs. Routing Config Scope & Trust Boundaries (`H5`)

Installation placement and role-routing configuration are strictly decoupled:

- **Config resolution precedence (whole versioned documents, no partial merge)**:
  1. Explicit invocation path (`--roles <path>`)
  2. Trusted project config (e.g. `<project>/.renacimiento/roles.<ade>[.<profile>].json`)
  3. Allowed user default (`~/.config/renacimiento/roles.<ade>[.<profile>].json`) — **only if `adapter.json` sets `allowUserDefaultRoles: true`** (e.g. Octopus sets `false`, remaining strictly project-scoped).
- **Fail-closed validation**: If the selected config file exists and fails `role-config.schema.json`, delegated routing halts immediately with `BLOCKED` and structured validation errors.
- **Remote & worktree pinning**: Delegated/remote work pins `{ projectIdentity, configSha256 }` from the resolved document so remote workers never drift onto a different host's config.
- **Trust ceiling invariant**: Project-level config can select within or narrow host-approved permissions/providers, but can **never** expand host trust, enable bypass permissions, or register unapproved credentials/endpoints.
- **`setup` skill boundary**: `adapters/<ade>/skills/setup/SKILL.md` only probes live choices, previews the exact config diff, and atomically writes the role config file. Generating project `verify-*` or formal verification skills stays a completely separate, explicitly authorized project mutation.

---

### 3.8 Shared Distribution Primitives + Per-ADE Distribution Drivers (`H6`)

Rather than forcing universal pointer stubs, `distribution/` provides shared safety primitives while each adapter implements a `DistributionDriver` choosing its native publication mode:

- **Shared primitives (`distribution/inventory.mjs`, `distribution/safety.mjs`)**:
  - Builds canonical inventory including all 58 skills, executable helper scripts (`skills/statechart/scripts/`, `skills/poteto-mode/scripts/`, `skills/show-me-your-work/scripts/`), and relative docs (`README.md`, `docs/guide/`) referenced by `poteto-help`.
  - Enforces ownership markers (recording `adapterId`, `profile`, `prefix`, `bundleRevision`, per-file SHA-256 hashes, `distributionMode`).
  - Refuses to overwrite foreign-owned directories, unexpected symlinks, or user-edited files (hash mismatch).
  - Stages writes atomically and rolls back completely on partial failure.
- **Pluggable distribution modes per adapter**:
  - `pointer_stub` (e.g. SE local/WSL placement referencing canonical bundle root so scripts/docs resolve intact)
  - `owned_tree` (e.g. Octopus copying a complete self-owned skill tree with preserved relative scripts and docs)
  - `native_plugin` (e.g. Orca publishing executable plugin manifest `orca-plugin.json` + `main.mjs` + WSL refresh)
  - `server_verified` (renamed from `server_registered` before `slice2-core-freeze`: Paseo daemon / T3 server probe verifying worker-visible skill roots locally and recording audited visibility registrations)
- No universal slash-command or path convention is promised by core.

---

### 3.9 Three Distinct Brief Personas (`H7`)

`runtime/briefs.mjs` separates brief generation into three strict contracts instead of one generic template:

| Persona | Path & Context Rules | Authority & Recursion | Reporting Metadata |
| --- | --- | --- | --- |
| **Coordinator** | Holds `EntryContext`, phase ledger, capability gate, canonical core root | Owns phase dispatch and user escalation | Owns run ledger and settlement reconciliation |
| **Ordinary Worker** | Uses **worker-local paths** (mapped for isolated worktree/copy/remote root); never assumes coordinator filesystem layout | Explicit `recursion: "forbidden"` unless coordinator explicitly authorizes nested delegation under the same batch contract (explicitly superseding `worker.md`'s generic nested-agent line) | Includes mandatory placement/digest self-check + explicit ADE terminal report protocol |
| **Blinded Candidate** (`eval`, `no-prose` ablation) | **Explicit precedence over generic worker kickoff**: suppresses `poteto-mode/SKILL.md` & `worker.md` injection (so `no-prose:37`'s zero-skills control stays genuinely zero-skills and never exposes `arena`/`eval`). Validates the **complete 10-word exclusion list** from `eval.md` (`eval`, `test`, `judge`, `experiment`, `rubric`, `score`, `compare`, `benchmark`, `candidate`, `arena`) across visible filenames, directory/branch names, prompt text, and injected context. | Scoped to candidate sandbox only; recursion forbidden | **All checks, placement verification, and dispatch/thread/batch/delivery settlement stay strictly outside the candidate-visible prompt** (carried out-of-band by the ADE transport). If the active ADE loader or transport injects revealing metadata or unconditional skill kickoffs that cannot be suppressed, the gate returns `BLOCKED`. |

---

## 4. Verification Strategy & Slice 1 Implementation Plan (`M1`)

### Dual-Layer Verification
1. **Core purity (`scripts/verify-harness-free.py`)**: continues enforcing zero host/model leaks and valid links across `skills/`, `docs/`, and `README.md`.
2. **Adapter contract & behavioral verification (`scripts/verify-adapters.mjs`)**:
   - Validates every `adapters/*/adapter.json` against `contracts/adapter.schema.json`.
   - Verifies zero cross-adapter imports/references (`adapters/A` never touches `adapters/B`).
   - Verifies transitive cross-skill link/name graph across all 58 skills and 22 playbooks stays inside `canonicalCoreRoot`.
   - Verifies installed output trees (preserved scripts, preserved `poteto-help` docs, ownership markers, non-destructive collision refusal).
   - Runs deterministic behavioral replay suites.

### Slice 1 Scope (Minimal Self-Proving First Implementation)
Implement the shared contracts, deterministic runtime engine, distribution primitives, and verifier—proven by **three offline replay fixtures** (zero live network/ADE calls required in CI):
1. `adapters/octopus/` replay fixture (batch open/seal, delivery rotation, `needs_input` + notice, wake failure reconciliation, project-only roles, `owned_tree` distribution).
2. `adapters/se/` replay fixture (1–8 role team run, scoped flags, report file collection, external sandbox copy + `readonly_guard` digest verification, `pointer_stub` distribution).
3. `adapters/_fixture-dummy/` third adapter added strictly under `adapters/` to prove **zero edits** to `skills/`, `contracts/`, `runtime/`, `distribution/`, or existing adapters.

**Mandatory Slice 1 Replay Test Matrix (13 scenarios):**
1. Transitive cross-entry resolution (`teach -> how`, `figure-it-out -> architect -> arena`, `no-prose -> eval.md`) preserving one `EntryContext`.
2. Invalid / corrupt role config -> fail-closed `BLOCKED` (no partial merge).
3. Preventive confinement vs verified placement negative tests -> (a) `source_snapshot.materialized=true` with `isolation_enforced=false` is `BLOCKED` for confinement-requiring ops; (b) write-then-restore tracked file and ignored-file write under `read_only_audited` are rejected for `read_only_enforced` ops.
4. Dirty-source / placement digest mismatch -> worker self-check terminal `blocked`, denominator preserved.
5. Crash-safe ambiguous launch (send -> crash before receipt, including fast finish-before-recovery where host `dedup_key` only matches unfinished tasks) -> never blindly replays; blocks unless durable correlation proves safety.
6. Scoped dedup & stale delivery -> stale `deliveryId` ignored, duplicate `(actor, channel, key)` idempotent, AND **identical `reportKey` from two distinct workers** both accepted without dropping either.
7. SE single-command `launchGroup(orderedSeats)` -> one 2-role invocation, one key, scoped flags, and a missing role preserved in denominator without shrinking it.
8. Correlated host waits -> (a) Octopus `needs_input` + answer rotates `activeDeliveryId`; (b) T3 exit-2 pending request belonging to an earlier run is rejected/blocked; (c) Paseo permission checkpoint correlates `(childId, requestId)` and preserves subscription without forcing delivery rotation.
9. Duplicate settlement wake and failed/ambiguous wake delivery -> bounded reconciliation without reseal.
10. Partial admission, dropout, `swarm` 1-retry evidence gap, and `agreed(ISSUES)` never treated as `PASS`.
11. Blinded candidate precedence & complete 10-word exclusion check -> suppresses `poteto-mode`/`worker.md` kickoff for `no-prose` zero-skills control, rejects visible `score.md` (and all 10 banned tokens across files/paths/prompts/context), and blocks when transport leaks metadata.
12. Safe install, collision refusal (foreign-owned, symlinked, user-edited), upgrade, and atomic rollback/uninstall across both `pointer_stub` and `owned_tree` modes (preserving `statechart` scripts and `poteto-help` docs).
13. Third dummy adapter (`adapters/_fixture-dummy/`) discovered purely by directory scan, passing all contract and replay checks with zero edits to `skills/`, `contracts/`, `runtime/`, `distribution/`, or existing adapters.

### Deferred Item
- **`L1` (Pointer-stub read latency)**: Deferred until real installed-session benchmarks exist; do not introduce speculative caching or static skill partitioning ahead of measurement.
