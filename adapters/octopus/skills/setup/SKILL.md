---
name: octopus-setup
description: Configure project-scoped Octopus role routing for renacimiento. Previews diff and atomically writes .renacimiento/roles.octopus.json only.
disable-model-invocation: true
---

# Octopus Setup

1. Probe live peers and advertised models from the active Octopus session (`list_peers`). Never guess unavailable slugs.
2. Load existing `<project>/.renacimiento/roles.octopus.json` if present; report schema errors before proposing edits.
3. Choose budget (`large`, `medium`, `small`) and scalar/panel role bindings `(peer, opaque model, options)`.
4. Preview the exact JSON diff and atomically write only `<project>/.renacimiento/roles.octopus.json`.
5. Keep verification-skill generation (`create-verification-skill`) as a separate explicit step, never bundled into config writes.
