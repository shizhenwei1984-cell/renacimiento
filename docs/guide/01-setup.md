# Set up renacimiento

This page covers installing the harness-agnostic skill set, adding optional project verification skills, and running your first task.

## Load the skills in your agent host

Every skill lives under `skills/<name>/SKILL.md` in the standard Agent Skills format. Link or copy `skills/` into whichever project or user skills directory your agent host reads (for example `.agents/skills/`).

These skills contain no host-specific tool names, paths, or model IDs:

- **Models and reasoning effort** come from your host's own settings. No model-config rule or slug file is required.
- **Multi-agent workflows** (`arena`, `swarm`, `interrogate`) use your host's delegation capability when available, and degrade gracefully when a host only offers one model or lacks local transcripts.

## Create project verification skills (optional)

Before running larger tasks, check whether your repository has a scripted way to drive the real app. If not, run:

```text
/create-verification-skill
```

[`/create-verification-skill`](../../skills/create-verification-skill/SKILL.md) inspects your repository and writes a project-local `verify-<app>/` skill that teaches agents to launch, health-check, drive, capture evidence from, and clean up your app. It proves the generated skill end to end before handing it over. [Verify and ship](./06-verify-and-ship.md#create-a-project-verification-skill) covers it in depth.

If your codebase has concurrency, retries, a state machine, or a parser where bugs are costly and tests rarely reach the failing interleaving, you can also generate a formal verification skill with [`/create-formal-verification-skill`](../../skills/create-formal-verification-skill/SKILL.md).

## Keep the cost in check

Multi-agent skills (`arena`, `swarm`, `interrogate`) spend extra tokens on parallel workers and review panels. To spend fewer:

- Adjust your host's default model or reasoning effort directly.
- Ask for fewer parallel candidates or slices when a decision is low-stakes.
- Save `/poteto-mode` for work that needs rigor. A small, obvious edit doesn't.

## Run your first task

Pick something real but small, and describe it the way you'd describe it to a colleague:

```text
/poteto-mode add a --json flag to this command. text output stays byte-identical. verify both.
```

`/poteto-mode` matches the task to a playbook (here, the Feature playbook), tracks its steps in a checklist, and routes to the other skills as needed. Re-invoke `/poteto-mode` when starting a new task or after context resets.

Next: [Route work through `/poteto-mode`](./02-poteto-mode.md).
