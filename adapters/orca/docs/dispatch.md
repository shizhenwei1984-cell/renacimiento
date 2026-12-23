# Orca Dispatch Operational Notes

- Uses `run-create` -> `task-create` -> `worker-start --worktree new-child` (4-concurrent policy window).
- Never falls back to bare `orca` on Linux outside an Orca terminal.
- Never polls `orchestration check` (which consumes mail). Permission prompts remain `human_only`.
- `worker_done` events must match both `taskId` and `dispatchId`.
