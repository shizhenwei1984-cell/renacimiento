# Orca Runtime Notes

- Detected declaratively via `ORCA_CLI_COMMAND` or `ORCA_DEV_REPO_ROOT` (`session_env`).
- Host executables inside the project root are refused (`HOST_EXECUTABLE_UNTRUSTED`).
- Orca plugin attachment emits `orca-plugin.json` (manifestVersion 2, `contributes.skills: []`) for human approval via `orca plugin dev load`.
