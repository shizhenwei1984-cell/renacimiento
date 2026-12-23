# Multi-ADE Live Smoke & Probe Report (`P1`–`P12`)

- **Date**: 2026-12-23
- **Host OS**: macOS (Apple Silicon / Darwin)
- **Baseline Commit**: `bd5a42fcd716f3f56b451217fd4d5dbab587fcfe` (Level 0) -> `8c76ee6bcee7025550c5e58f0abaeef0b86be3b5` (Level 1 SE)
- **Installed ADEs on Host**:
  - **Octopus**: `/Applications/Octopus-0D.app` (live `octopus-collab` MCP server active in session `a3132719ce0d436b99d34e2433811c3f`)
  - **Super Engineering**: `/Applications/super.engineering.app` (`super.engineering-cli 95a6731762fbe5bbd1d493a51ab6480743633b5a api=46 watch=7 hooks=15 history=3 git=11`; live daemon probed on disposable `/private/tmp` workspaces and cleaned up afterward)
- **Not Installed on Host**: Orca (`orca`/`orca-dev`/`orca-ide`), Paseo (`paseo`), T3 Code (`t3`/`t3-code`), Windows/WSL.
- **Installed Harnesses on `PATH`**: `codex`, `agy`, `devin`, `cursor-agent`.

---

## 1. Real-World Drifts Discovered & Calibrated

Running real Level 0 & Level 1 probes against live `Octopus-0D.app` and live `super.engineering.app` (`api=46`) uncovered **nine concrete code/schema drifts** that passed all synthetic tests prior to live probing. All nine are now calibrated and locked with regression tests (`U9-2`, `U9-3`, `U10-2`, and live-faithful fakes):

### Octopus (`Octopus-0D.app` / `octopus-collab` MCP)
1. **`prepare_source_snapshot` field names (`adapters/octopus/driver.mjs`)**:
   - **Observed live**: Returns `snapshot_id`, `head`, `fingerprint`, `staged_patch_sha256`, `unstaged_patch_sha256`, `untracked_file_count`, `untracked_bytes`, `include_uncommitted`, `snapshot_storage`, `read_only_enforcement` (recorded in [`tests/fixtures/hosts/octopus/v1/live-probe-shapes.json`](../../tests/fixtures/hosts/octopus/v1/live-probe-shapes.json)).
   - **Fix**: Calibrated `prepareSource` and `tests/fakes/octopus/fake-mcp.mjs` from old `source_snapshot_id`/`head_sha`/`source_digest`/`dirty`.
2. **`await_events` top-level event shape (`adapters/octopus/driver.mjs`)**:
   - **Observed live**: Returns `{ events: [...], cursor }` where `task_id`, `thread_id`, `delivery_id`, `event_id`, `seq`, `kind`, `state` are **top-level event keys** and `payload` holds `{ message, status, outcome, summary, artifacts, modified_files, delivery_id, exit_reason, delivery }`.
   - **Fix**: Calibrated `reconcile` to read top-level `ev.task_id` / `ev.thread_id` / `ev.delivery_id` and map `outcome` (`agreed`→`done`, `blocked`→`failed`, `continue`→`running`, `needs_input`→`needs_input`).
3. **CLI `setup plan --op <opId>` lost `--project` / `--plan` across exit-10 relay (`cli/commands/setup.mjs`)**:
   - **Fix**: Persisted `{ projectRoot, scope, profile, planPath, answersPath }` in `HostOperationJournal.init(..., { pinnedDomain })` and restored them on `--op` resume (`U9-3`).

### Super Engineering (`/Applications/super.engineering.app`, `api=46`)
4. **`se team run` flags (`adapters/se/driver.mjs`, `adapters/se/host.json`, `tests/fixtures/hosts/se/v1/help.txt`)**:
   - **Observed live**: `se team run` takes `--prompt TEXT` only (no `--prompt-file`, no `--result-file`; `--result-file` belongs on the worker's `se team report`). SE itself appends the exact `se team report --run <ID> --role <LABEL> ...` trailer to each role prompt.
   - **Fix**: Emitted `--prompt TEXT`, updated `requiredTeamRunFlags`, replaced fake help with real `api=46` help, and enforced flag checks in `fake-se.mjs`.
5. **macOS binary discovery (`adapters/se/host.json`, `adapters/se/driver.mjs`)**:
   - **Observed live**: Real paths are `~/.super.engineering/bin/se` (`cli_install_path`) and `/Applications/super.engineering.app/Contents/MacOS/se` (lowercase dotted bundle name).
   - **Fix**: Updated `appBundleCandidates` and `resolveSeBin` fallback (still gated by `HostPort` outside-project containment).
6. **`se chat providers --json` schema (`adapters/se/driver.mjs:setup.fetchCatalog`)**:
   - **Observed live**: Returns `{ providers: [{ provider_key, display_name, enabled, models: [{ id, label, supported_reasoning_efforts }], supported_reasoning_efforts, supported_permission_modes }] }` (recorded in [`tests/fixtures/hosts/se/v1/live-probe-shapes.json`](../../tests/fixtures/hosts/se/v1/live-probe-shapes.json)).
   - **Previous drift**: Driver read `p.id`, `p.reasoningLevels`, treated `p.models` as string array, and did not skip `enabled: false`.
   - **Fix**: Calibrated `fetchCatalog` and `fake-se.mjs` to `provider_key`, `enabled !== false`, object `models[].id`, and unioned `supported_reasoning_efforts`.
7. **`se team run` / `se team list` / `se team status` / `se agent stop` JSON envelopes (`adapters/se/driver.mjs`)**:
   - **Observed live**:
     - `se team run --output json` -> `{ kind: "team_run", response: { run: { id, worktree_path, roles: [{ label, stable_target_id, model, state, report }], state, idempotency_key }, idempotent_replay?: true } }` (not `{ teamId, members: [{ id }] }`!).
     - `se team list --worktree <realpath> --output json` -> `{ kind: "team_runs", response: { runs: [{ id, idempotency_key, state, roles }] } }` (requires `--worktree`!).
     - `se team status --run <id> --worktree <realpath> --output json` -> `{ kind: "team_run", response: { run, synthesis } }`.
     - `se agent stop --to id:<stable_target_id> --worktree <realpath> --output json` -> `{ kind: "agent_stop", response: { targets: [{ ok: true, target }] } }`.
   - **Fix**: Calibrated `launchGroup`, `reconcileUncertainEffect`, wired real `reconcile` (`se team status --run`) and real `cancelSeat` (`se agent stop --to id:...`), and updated `fake-se.mjs` (`U10-2`).
8. **macOS `--worktree` `realpath` requirement (`adapters/se/driver.mjs`)**:
   - **Observed live**: Passing `--worktree /tmp/...` (symlink to `/private/tmp/...`) fails with `cli_error: not_found ("no live workspace for /tmp/...")`, while canonical `/private/tmp/...` succeeds immediately.
   - **Fix**: Added `canonicalWorktreePath()` (`fs.realpathSync` with `path.resolve` fallback) across all SE commands taking `--worktree`.
9. **SE child session env var matrix (`adapters/se/adapter.json`)**:
   - **Observed live** (key names only, zero values logged): SE injects `SUPER_ENGINEERING_INSTANCE_ID`, `SUPER_ENGINEERING_TERMINAL_ID`, `SUPER_ENGINEERING_WORKTREE_PATH`, `SUPER_ENGINEERING_WORKSPACE_PATH`, `SUPER_ENGINEERING_LOCAL_API_SOCKET`, `SUPER_ENGINEERING_MANAGED_AGENT`, and session capability var `SUPER_ENGINEERING_LOCAL_API_SESSION_CAPABILITY` (plus legacy `SUPERCONDUCTOR_*` aliases).
   - **Fix**: Added the required runtime vars to `adapters/se/adapter.json:hostProcessEnv` while keeping `detection.rules[].envPresent` strictly non-secret (`SUPER_ENGINEERING_TERMINAL_ID`, `SUPER_ENGINEERING_INSTANCE_ID`).

---

## 2. Live Execution Summary

### Octopus (`Octopus-0D.app`, `octopus-collab` MCP)
- **Tool inventory**: 17/17 tools matched `tests/fixtures/hosts/octopus/v1/tools.json`.
- **`resolve-ade`**: `RESOLVED` (`octopus / attached_mcp`, `tier1_session`).
- **`doctor --host --adapter octopus`**: `4 / 11` allowed (`feature.worker`, `arena.candidate`, `how.explore_audited`, `recall.history_mine`); `7 / 11` fail-closed (`strict_isolation: false`, no blinding suppression/raw transcript).
- **`setup plan --adapter octopus`**: discovered 4 peers (`codex`, `devin`, `agy`, `cursor`), all `modelPolicy: "opaque"`.
- **`prepare_source_snapshot` + `release_source_snapshot`**: verified both clean and dirty trees (`staged_patch_sha256`, `unstaged_patch_sha256`, `untracked_file_count`, zero worktree mutation).

### Super Engineering (`/Applications/super.engineering.app`, `api=46`)
- **`se status --json`**: `ok: true`, `api_version: 46`, `cli_install_path: "~/.super.engineering/bin/se"`.
- **`se layout capabilities --output json`**: `team_runs: true`, `team_runs_read: true`.
- **`se chat providers --json`**: 13 total providers, 5 enabled (`antigravity`, `codex`, `cursor`, `devin`, `grok`).
- **Live Level 1 `se team run` / replay / conflict / cancel / `agent stop`** (on disposable `/private/tmp` workspace, deleted afterward via `se workspace delete --confirm`):
  - Fresh `se team run --idempotency-key rn-p3-exact` -> `exit=0`, `state: "Running"`, `id: "d510dc90d573"`, `stable_target_id: "chat:codex-17980258729575"`.
  - Active same-key same-role retry -> `exit=0`, same run ID, `response.idempotent_replay: true` (zero duplicate launch).
  - Active same-key different-role retry -> `exit=3`, `error.code: "idempotency_conflict"`.
  - `se team cancel --run d510dc90d573` -> `exit=0`, `state: "Cancelled"`.
  - **Post-terminal-cancel** same-key same-role retry -> `exit=0`, same cancelled run ID, `response.idempotent_replay: true` (zero duplicate launch even after terminal cancel).
  - `se agent stop --to id:chat:codex-17980258729575` -> `exit=0`, `response.targets[0].ok: true`.
- **Live `P10` worktree vs external clone probe** (disposable `/private/tmp` repo + `git worktree add` + `git clone`, deleted afterward):
  - Unregistered repo, unregistered linked worktree, and unregistered external clone all return `cli_error: not_found`.
  - `se worktree open <realpath> --label probe-wt` registers a linked `git worktree add` inside the **existing workspace**; `se team list --worktree <realpath>` then succeeds.
  - `se workspace open <realpath>` registers an external `git clone` as a **new separate workspace**; `se team list --worktree <realpath>` then succeeds.

---

## 3. Probe Status Matrix (`P1`–`P12`)

| Probe | Status | Observed Evidence & Current Runtime Posture |
|---|---|---|
| **P1** | `SETTLED` (Live Octopus) | Live `await_events` schema & execution confirm bounded global inbox with sequence gaps (cannot prove `proven_absent` -> `reconcileUncertainEffect` stays `unverifiable`). Live top-level event shape calibrated in `adapters/octopus/driver.mjs`. |
| **P2** | `NOT_INSTALLED_ON_HOST` | Orca CLI/app not installed on this Mac; Orca uncertain launch stays `unverifiable` fail-closed. |
| **P3** | `SETTLED` (In-process live; restart documented) | Live SE `api=46` proved same-key same-role replay returns original run with `idempotent_replay: true` **both while active AND after terminal cancel**, and different roles fail with `idempotency_conflict` (exit `3`). Restart non-resumption documented in `se team --help`; crash-across-restart remains unkeyed + `reconcileUncertainEffect` via `se team list --worktree <realpath>`. |
| **P4** | `SETTLED` (Live SE `api=46`) | Captured exact live JSON envelopes for `team run`, `team list`, `team status`, `team cancel`, `agent stop`, `chat providers`, and `layout capabilities` (recorded in `tests/fixtures/hosts/se/v1/live-probe-shapes.json`). Confirmed `se team run` takes `--prompt TEXT` only (`--result-file` is on `se team report`); SE auto-appends the report trailer. Driver & fake calibrated (`U10-2`). |
| **P5** | `NOT_INSTALLED_ON_HOST` | T3 Code not installed on this Mac; exit-2 correlation & `outside_mcp` remain fail-closed. |
| **P6** | `NOT_INSTALLED_ON_HOST` | macOS host (no Windows/WSL or Orca). |
| **P7** | `SETTLED` (Live Octopus snapshot) | Executed clean and dirty `prepare_source_snapshot` on `Octopus-0D.app`; verified distinct `staged_patch_sha256`, `unstaged_patch_sha256`, `untracked_file_count`, and zero caller-worktree mutation. |
| **P8** | `PARTIAL` (Octopus + SE settled) | **Octopus GUI ACP settled**: 0 `OCTOPUS_*` env vars (`session_mcp` only). **SE settled**: live `se terminal new` env-key probe confirmed exact `SUPER_ENGINEERING_*` + `SUPERCONDUCTOR_*` keys and separated `SUPER_ENGINEERING_LOCAL_API_SESSION_CAPABILITY` into `hostProcessEnv` only. Orca/Paseo/T3 not installed. |
| **P9** | `PARTIAL` (Fail-closed) | Live Octopus (`strict_isolation: false`, `worktree_copy_with_agent_plan_mode`) confirms no candidate skill suppression and no raw file-open transcript; `eval.*` / `no_prose.transcript_audit` remain `BLOCKED`. |
| **P10** | `SETTLED` (Live SE `api=46`) | Proved `se team ... --worktree` requires canonical `realpath` of a **live registered workspace/worktree**: unregistered linked worktrees & external clones both return `not_found`; `se worktree open` attaches a linked worktree to the same workspace while `se workspace open` registers an external clone as a separate workspace. Multi-seat independent placement still cannot share one `se team run` (`PLACEMENT_UNVERIFIED`). |
| **P11** | `PARTIAL` (macOS AGY settled) | Observed on macOS host: AGY loads BOTH `~/.agents/skills` (129 entries) and `~/.gemini/config/skills` (67 entries); two other per-harness home skill roots (67 and 66 entries) and `~/.config/opencode/skills` (67) hold legacy `se-*` installs. Confirms `--prefix rn-` collision avoidance and single-root `~/.agents/skills` default in `distribution/harness-roots.json`. Windows/WSL & other loaders pending. |
| **P12** | `SETTLED` (macOS AGY) | Verified `~/.local/state`, `~/.local/share`, and `~/.config` are all writable from live sandboxed macOS AGY session (`runtime/ledger-store.mjs` external XDG state confirmed viable). |
