# Super Engineering (SE) Dispatch Contract

- **Group launch**: `launchGroup(orderedSeats)` submits 1–8 ordered roles in one keyed `se team` command with scoped flags (`--reasoning`, etc.) and report-file outputs, preserving any missing/rejected role in the phase denominator.
- **Read-only audit guard**: Uses `shared/readonly_guard.py` for `read_only_audited` operations only. Hard `read_only_enforced` / preventive confinement operations require host-enforced confinement before work release (`BLOCKED` otherwise).
- **Parallel write isolation**: Uses external sandbox copies with worker self-check of root, HEAD, and `sourceDigest`.
