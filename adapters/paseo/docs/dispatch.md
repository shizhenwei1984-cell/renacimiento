# Paseo Dispatch Operational Notes

- Supports `attached_mcp` (auto-bind via `create_workspace`, `create_agent`, `list_pending_permissions`) and `external_cli` (Tier-0 explicit only).
- Never omits `workspaceId` on placed operations; requires named `refs/heads/<name>` branch and verifies HEAD SHA after materialization.
- Permission checkpoints are in-place: coordinator may `deny`, `allow` is `human_only`, never sends `updatedPermissions`, and preserves existing subscription/delivery without turn rotation.
