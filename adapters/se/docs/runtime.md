# Super Engineering (SE) Runtime Notes

- **Distribution mode**: `pointer_stub` with `--prefix se-` and ownership markers, resolving scripts and referenced docs through `canonicalCoreRoot`.
- **No recursive orchestration**: Delegated SE workers never spawn nested `se team` or `se layout` orchestration.
