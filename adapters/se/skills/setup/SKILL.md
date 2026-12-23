---
name: se-setup
description: Configure Super Engineering (SE) role routing for renacimiento. Previews diff and atomically writes roles.se.json only.
disable-model-invocation: true
---

# SE Setup

1. Enumerate providers and reasoning levels advertised by the local SE installation.
2. Load existing `<project>/.renacimiento/roles.se.json` (or user default `~/.config/renacimiento/roles.se.json`) as a whole document; halt on invalid JSON.
3. Confirm budget (`large`, `medium`, `small`) and per-role `(peer, opaque model, options)` bindings.
4. Preview the exact JSON diff and atomically write only the role config file. Keep `verify-*` skill generation as a separate explicit command.
