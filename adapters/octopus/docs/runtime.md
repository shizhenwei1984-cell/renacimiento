# Octopus Runtime Notes

- **Distribution mode**: `owned_tree` (complete self-owned skill tree with preserved scripts and `poteto-help` docs).
- **Healthy wait**: Yield cleanly after `batch_seal`; never poll in a loop. Reconcile exact task IDs on settlement wake or failed wake delivery.
