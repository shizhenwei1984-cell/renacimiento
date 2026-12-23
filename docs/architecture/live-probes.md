# Multi-ADE Live Smoke & Probe Report (`P1`–`P12`)

- **Date**: 2026-12-23
- **Host OS**: macOS (Apple Silicon / Darwin)
- **Baseline Commit**: `bd5a42fcd716f3f56b451217fd4d5dbab587fcfe`
- **Installed ADEs on Host**:
  - **Octopus**: `/Applications/Octopus-0D.app` (live `octopus-collab` MCP server active in session `a3132719ce0d436b99d34e2433811c3f`)
  - **Super Engineering**: `/Applications/super.engineering.app/Contents/MacOS/se` (`super.engineering-cli 95a6731762fbe5bbd1d493a51ab6480743633b5a api=46 watch=7 hooks=15 history=3 git=11`; GUI daemon stopped during probe)
- **Not Installed on Host**: Orca (`orca`/`orca-dev`/`orca-ide`), Paseo (`paseo`), T3 Code (`t3`/`t3-code`), Windows/WSL.
- **Installed Harnesses on `PATH`**: `codex`, `agy`, `devin`, `cursor-agent`.

---

## 1. Real-World Drifts Discovered & Calibrated

Running real Level 0 probes against live `Octopus-0D.app` and real `super.engineering-cli` (`api=46`) uncovered **five concrete code/schema drifts** that passed all synthetic tests prior to live probing. All five have been calibrated and locked with regression tests (`U9-2`, `U9-3`, and strict `fake-se.mjs` flag validation):

1. **Octopus `prepare_source_snapshot` field names (`adapters/octopus/driver.mjs`)**:
   - **Observed live**: Returns `snapshot_id`, `head`, `fingerprint`, `staged_patch_sha256`, `unstaged_patch_sha256`, `untracked_file_count`, `untracked_bytes`, `include_uncommitted`, `snapshot_storage`, `read_only_enforcement` (recorded in [`tests/fixtures/hosts/octopus/v1/live-probe-shapes.json`](../../tests/fixtures/hosts/octopus/v1/live-probe-shapes.json)).
   - **Previous drift**: Driver read `source_snapshot_id`, `head_sha`, `source_digest`, `dirty` — causing `prepareSource` to return `ok: false, snapshotId: null` on live Octopus.
   - **Fix**: Calibrated `prepareSource` and `tests/fakes/octopus/fake-mcp.mjs` to the live schema while retaining backward-compatible fallbacks.

2. **Octopus `await_events` top-level event shape (`adapters/octopus/driver.mjs`)**:
   - **Observed live**: Returns `{ events: [...], cursor }` where `task_id`, `thread_id`, `delivery_id`, `event_id`, `seq`, `kind`, `state` are **top-level event keys** and `payload` holds `{ message, status, outcome, summary, artifacts, modified_files, delivery_id, exit_reason, delivery }` (no `payload.task_id`).
   - **Previous drift**: `reconcile` read `ev.payload.task_id` (`undefined` on real Octopus) and passed raw `agreed`/`blocked` instead of reducer statuses (`done`/`failed`).
   - **Fix**: Calibrated `reconcile` to read top-level `ev.task_id` / `ev.thread_id` / `ev.delivery_id` and map `outcome` (`agreed`→`done`, `blocked`→`failed`, `continue`→`running`, `needs_input`→`needs_input`).

3. **Super Engineering `se team run` flags (`adapters/se/driver.mjs`, `adapters/se/host.json`, `tests/fixtures/hosts/se/v1/help.txt`, `tests/fakes/se/fake-se.mjs`)**:
   - **Observed live**: `se team run` accepts `--prompt TEXT` and has **no `--prompt-file` and no `--result-file`** (`--result-file PATH` belongs on the worker's `se team report --run ID --role LABEL --status done|failed --summary TEXT [--result-file PATH]`).
   - **Previous drift**: Driver passed nonexistent `--prompt-file` and `--result-file` flags to `se team run`, and `tests/fixtures/hosts/se/v1/help.txt` invented both flags.
   - **Fix**: Driver now emits `--prompt TEXT` (embedding the external brief copy path and exact `se team report ... --result-file <path>` instruction); `host.json` requires `--prompt`; `help.txt` records real `api=46` help; `fake-se.mjs` rejects `--prompt-file`/`--result-file` with exit `2`.

4. **Super Engineering macOS app-bundle path (`adapters/se/host.json`, `adapters/se/driver.mjs`)**:
   - **Observed live**: Real macOS app bundle binary is `/Applications/super.engineering.app/Contents/MacOS/se` (lowercase dotted app name), not `/Applications/Super Engineering.app/Contents/MacOS/se`, and `resolveSeBin` did not check `appBundleCandidates`.
   - **Fix**: Updated `appBundleCandidates` and added safe fallback lookup in `resolveSeBin` (still validated by `HostPort` outside-project containment). Verified `RENACIMIENTO_LIVE=se node tests/live/smoke.mjs` auto-discovers the real binary without `RENACIMIENTO_SE_BIN`.

5. **CLI `setup plan --op <opId>` lost `--project` / `--plan` across exit-10 relay (`cli/commands/setup.mjs`)**:
   - **Observed live**: Resuming `setup plan --op <opId> --results - --json` without repeating `--project` and `--plan` fell back to `process.cwd()` and skipped writing the plan file.
   - **Fix**: Persisted `{ projectRoot, scope, profile, planPath, answersPath }` in `HostOperationJournal.init(..., { pinnedDomain })` and restored them on `--op` resume (locked by `U9-3`).

*Additional live schema note (non-breaking, deferred)*: Live `octopus-collab` `reply_thread` schema supports `idempotency_key` for durable pre-ack dedup. `adapters/octopus/driver.mjs` keeps `reply_thread` classified as `unkeyed` until a Level 2 live retry probe verifies `deduplicated: true` behavior across host restarts.

---

## 2. Live Level 0 Execution Results

### Octopus (`Octopus-0D.app`, `octopus-collab` MCP)
- **Tool inventory**: 17/17 tools matched `tests/fixtures/hosts/octopus/v1/tools.json`.
- **`resolve-ade --mcp-inventory - --json`**: `RESOLVED` (`adapterId: "octopus"`, `route: "attached_mcp"`, `selectionSource: "tier1_session"`).
- **`doctor --host --adapter octopus --json`** (3 exit-10 relay hops fed with real live MCP responses):
  - `callerSessionId`: `"a3132719ce0d436b99d34e2433811c3f"` (`sessionOwnershipProven: true`)
  - `strict_isolation`: `false` (`isolationEnforced: false`, `readOnlyPreventive: false`)
  - **`operationsCoverage`: `4 / 11` allowed**:
    - **Allowed (4)**: `feature.worker`, `arena.candidate`, `how.explore_audited`, `recall.history_mine`
    - **Blocked (7, fail-closed)**: `arena.cross_judge` (`READ_ONLY_UNPROVEN`), `interrogate.adversary` (`CONFINEMENT_UNPROVEN`), `swarm.write_slice` (`CONFINEMENT_UNPROVEN`), `swarm.readonly_slice` (`READ_ONLY_UNPROVEN`), `eval.blinded_candidate` (`BLINDING_TRANSPORT_LEAK`), `eval.subjective_judge` (`READ_ONLY_UNPROVEN`), `no_prose.transcript_audit` (`GATE_UNSATISFIED`)
- **`setup plan --adapter octopus --scope project`** (1 exit-10 relay hop with real `list_peers`):
  - Catalog discovered 4 peers: `codex` (`vendor: "openai"`), `devin` (`vendor: "cognition"`), `agy` (`vendor: null`), `cursor` (`vendor: null`), all `modelPolicy: "opaque"`.
- **`prepare_source_snapshot` + `release_source_snapshot`** (both clean & dirty live runs, snapshots immediately released):
  - Clean (`include_uncommitted: false`): `staged_patch_sha256 == unstaged_patch_sha256 == e3b0c442...`, `untracked_file_count: 0`, `read_only_enforcement: "worktree_copy_with_agent_plan_mode"`.
  - Dirty (`include_uncommitted: true`): `staged_patch_sha256 == e3b0c442...`, `unstaged_patch_sha256 == 5ffe65bc...` (non-empty), `untracked_file_count: 1` (`1584` bytes), zero mutation to caller worktree.

### Super Engineering (`/Applications/super.engineering.app/Contents/MacOS/se`)
- **`RENACIMIENTO_LIVE=se node tests/live/smoke.mjs`**: `PROBED`
  - `version`: `super.engineering-cli 95a6731762fbe5bbd1d493a51ab6480743633b5a api=46 watch=7 hooks=15 history=3 git=11`
  - `flagsVerified`: `true`, `missingFlags`: `[]`
  - `se status --json`: `{"kind":"cli_error","error":{"code":"unavailable","message":"No live super.engineering instances found."}}` -> `sessionOwnershipProven: false`
- **`doctor --host --adapter se --json`**: exit `3`, `code: "HOST_SESSION_UNOWNED"`, `operationsCoverage: 0 / 11` (honest fail-closed while GUI app is stopped).
- **Verified additional real SE CLI surfaces (Level 0 `--help` / `instructions`)**:
  - `se team cancel --run ID [--worktree PATH] [--output text|json]` and `se agent stop --to TARGET` exist (kept fail-closed in `cancelSeat` until live daemon JSON envelope is captured).
  - `se agent answer --to TARGET --answer TEXT [--request ID]` handles `pending_question`; approvals stay human-only.
  - `se layout capabilities --output json` advertises `team_runs` and `team_runs_read`.
  - `se chat providers --provider KEY --json` lists per-provider models and reasoning levels.

---

## 3. Probe Status Matrix (`P1`–`P12`)

| Probe | Status | Observed Evidence & Current Runtime Posture |
|---|---|---|
| **P1** | `SETTLED` (Level 0 live) | Live `await_events` schema & execution confirm bounded global inbox with sequence gaps (cannot prove `proven_absent` -> `reconcileUncertainEffect` stays `unverifiable`). Live event shape calibrated in `adapters/octopus/driver.mjs`. |
| **P2** | `NOT_INSTALLED_ON_HOST` | Orca CLI/app not installed on this Mac; Orca uncertain launch stays `unverifiable` fail-closed. |
| **P3** | `PARTIAL (APP_STOPPED)` | `se team --help` (`api=46`) documents same-caller `idempotent_replay`, role-mismatch `idempotency_conflict`, and non-resumption on app restart (unreported roles marked Failed). Live replay test awaits running SE app; SE launch stays `unkeyed`. |
| **P4** | `PARTIAL (APP_STOPPED)` | Confirmed `se team run` takes `--prompt TEXT` only (no `--prompt-file`, no `--result-file`; `--result-file` is on `se team report`). `se layout run` / `se agent send` / `se worktree create` support `--from-file`. Live JSON envelopes of `team run` / `team status` await running SE app. |
| **P5** | `NOT_INSTALLED_ON_HOST` | T3 Code not installed on this Mac; exit-2 correlation & `outside_mcp` remain fail-closed. |
| **P6** | `NOT_INSTALLED_ON_HOST` | macOS host (no Windows/WSL or Orca). |
| **P7** | `SETTLED` (Live snapshot) | Executed clean and dirty `prepare_source_snapshot` on `Octopus-0D.app`; verified distinct `staged_patch_sha256`, `unstaged_patch_sha256`, `untracked_file_count`, and zero caller-worktree mutation. |
| **P8** | `PARTIAL` | **Octopus GUI ACP settled**: 0 `OCTOPUS_*` env vars exist -> `session_mcp` only. **SE Level 0**: `se instructions orchestration` states app injects session ID + capability env vars (`se instance current --json` authoritative); exact var names await running SE app. Orca/Paseo/T3 not installed. |
| **P9** | `PARTIAL` (Fail-closed) | Live Octopus `orchestrator_capabilities` (`strict_isolation: false`) & `prepare_source_snapshot` (`worktree_copy_with_agent_plan_mode`) confirm no candidate skill suppression and no raw file-open transcript; `eval.*` / `no_prose.transcript_audit` remain `BLOCKED`. |
| **P10** | `PARTIAL (APP_STOPPED)` | `se instructions worktree` + `se workspace open` document registering external `git worktree add` via `se worktree open [PATH]` and new-workspace creation for unknown project roots. Live `se team run --worktree <external-clone>` awaits running SE app; multi-seat independent placement stays `PLACEMENT_UNVERIFIED`. |
| **P11** | `PARTIAL` (macOS AGY settled) | Observed on macOS host: AGY loads BOTH `~/.agents/skills` (129 entries) and `~/.gemini/config/skills` (67 entries); two other per-harness home skill roots (67 and 66 entries) and `~/.config/opencode/skills` (67) hold legacy `se-*` installs. Confirms `--prefix rn-` collision avoidance and single-root `~/.agents/skills` default in `distribution/harness-roots.json`. Windows/WSL & other loaders pending. |
| **P12** | `SETTLED` (macOS AGY) | Verified `~/.local/state`, `~/.local/share`, and `~/.config` are all writable from live sandboxed macOS AGY session (`runtime/ledger-store.mjs` external XDG state confirmed viable). |
