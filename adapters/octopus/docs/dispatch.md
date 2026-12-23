# Octopus Dispatch Contract

Maps `renacimiento` phase dispatch onto Octopus GUI ACP session-scoped collaboration batches (`batch_open`, `delegate_task`, `batch_seal`, `reply_thread`, `send_message`, `read_session`).

- **One owned batch per phase** (`join_policy: "all"`, `wake_policy: "idle_only"`).
- **Confinement vs. placement**: `source_snapshot.materialized=true` with `isolation_enforced=false` proves initial placement only, not preventive confinement. Confinement-requiring operations block unless `isolation_enforced=true`.
- **Uncertain launch**: Because host deduplication keys match unfinished tasks only, never auto-replay an unacknowledged send without durable completion correlation.
- **`needs_input`**: Worker persists `needs_input` on its active delivery and sends one `send_message` notice (`expect_reply: false`). Coordinator answer rotates `activeDeliveryId`.
