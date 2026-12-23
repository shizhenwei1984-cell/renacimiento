# T3 Code Dispatch Operational Notes

- Supports `internal_mcp` (auto-bind via `t3-code` server; `keyed` only within the same provider session), `outside_mcp` (Tier-0 explicit only), and `host_cli` (Tier-0 explicit only).
- Never reuses a thread across attempts.
- On `host_cli`, launches with `--wait`, captures stderr `Thread <id>` via `earlyReceipt`, and on exit 2 proves pending request ownership via `t3 thread show --json` before any response (otherwise `UNCORRELATED_WAIT`). Never calls `t3 thread send` prior to correlation.
