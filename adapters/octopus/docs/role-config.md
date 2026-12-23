# Octopus Role Configuration

- **Project-only routing**: `allowUserDefaultRoles: false`. Config lives at `<project>/.renacimiento/roles.octopus.json` (or explicit `--roles <path>`).
- **Whole-document validation**: Malformed JSON or schema failure halts delegated routing with `BLOCKED`.
- **Verification**: Validate peers and vendor metadata against live `list_peers` evidence before dispatch.
