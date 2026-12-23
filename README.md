# renacimiento

Personal, harness-agnostic agent skills and workflows built on top of MIT-licensed [pstack](https://github.com/cursor/plugins/tree/main/pstack) (`0.15.51`, `cursor/plugins` commit `aa9d1dfec8a1e0a24e6cd71fb4f85d8ce66e75cb`).

This is an independent repository (not a fork) maintained at `https://github.com/shizhenwei1984-cell/renacimiento`. See [NOTICE.md](NOTICE.md) and [LICENSE](LICENSE) for attribution and license details.

## What makes renacimiento harness-agnostic

All skills under [`skills/`](./skills/) follow the portable Agent Skills format (`SKILL.md` with YAML frontmatter) and strip out vendor/host harness coupling:

- **No host-specific tool schemas or paths**: skills express capabilities (isolated worktrees, read-only exploration, structured user questions, checklists, recurring checks) instead of hardcoding host-specific tool names, config paths, or transcript directories.
- **No hardcoded model slugs**: skills never pin model identifiers, reasoning-budget rule files, or vendor-specific suffixes. Models and reasoning effort are owned by your agent host; multi-model workflows (`arena`, `interrogate`, `show-me-your-work`, `eval`) express diversity as a capability preference and degrade cleanly on single-model hosts.
- **No platform-only packs**: host-bound plugins, model-config generators, and platform automation packs are excluded.
- **Structurally enforced**: run `python3 scripts/verify-harness-free.py` to check frontmatter, relative links, and zero harness/model leakage across the repository.

## Get started

### Unified Multi-ADE Install (Recommended)

`renacimiento` adapts the 58 portable skills to five Agent Development Environments (**Octopus**, **Super Engineering (SE)**, **Orca**, **Paseo**, and **T3 Code**) through one unified installation (59 entries: 58 portable skills + 1 unified `rn-setup`, zero edits to `skills/`):

```bash
# Install one unified rn-* skill set (default) with optional Orca/Paseo/T3 attachments
node bin/renacimiento.mjs install --prefix rn- --attach orca,paseo,t3-code --json

# Or install bare canonical names (fails closed on collisions with a --prefix rn- hint)
node bin/renacimiento.mjs install --prefix "" --json

# Or install a statically pinned per-ADE command set alongside the unified set
node bin/renacimiento.mjs install --adapter octopus --prefix oct- --json

# Check installation integrity & host capabilities
node bin/renacimiento.mjs doctor --target <target-dir> --prefix rn- --json

# Configure role routing (two-phase plan -> apply --expect <digest>)
node bin/renacimiento.mjs setup plan --adapter se --scope project --plan /tmp/plan.json --json
```

**Retiring legacy `se-*` / `octopus-*` skill packs**: `renacimiento` never overwrites foreign-owned directories (`FOREIGN_COLLISION`, exit `4`). Install under `--prefix rn-` first, verify with `doctor`, and then remove legacy directories manually once satisfied.

**Direct standalone use (no ADE)**: Point your agent host directly at [`skills/`](./skills/) for single-agent workflows; start any non-trivial task with [`/poteto-mode`](./skills/poteto-mode/SKILL.md).

**Architecture & verification**:
- [Multi-ADE Adaptation Architecture](./docs/architecture/multi-ade.md) and [Slice 2 Design (Unified Naming & Real Drivers)](./docs/architecture/slice2-design.md)
- Run the full verification suite: `npm run verify` (`node scripts/run-tests.mjs && node scripts/verify-adapters.mjs && python3 scripts/verify-harness-free.py`)

New here? Read the [guide](./docs/guide/README.md) or ask [`/poteto-help`](./skills/poteto-help/SKILL.md).

## Usage

Use [`/poteto-mode`](./skills/poteto-mode/SKILL.md) at the start of a task. It reads your request, matches one of twenty-two playbooks, tracks the steps in a checklist, and routes to the other skills as needed.

```text
/poteto-mode this pr has a subtle bug where the scroll drifts every 750ms even when idle. repro
first, then fix and verify.
```

```text
/poteto-mode i'm going to bed. land the stack even if ci flakes. i want everything merged by
morning.
```

<details>
<summary>the twenty-two playbooks</summary>

| playbook | for |
|---|---|
| [investigation](./skills/poteto-mode/playbooks/investigation.md) | a read-only question. how does x work, why was y built this way, are we sure. |
| [bug fix](./skills/poteto-mode/playbooks/bug-fix.md) | reproduce a defect, root-cause it, and fix with runtime evidence. |
| [perf](./skills/poteto-mode/playbooks/perf-issue.md) | trace a measured slowness and improve it against a baseline. |
| [hillclimb](./skills/poteto-mode/playbooks/hillclimb.md) | sustained, scientific improvement of one metric against a target, looping hypotheses with before/after measurement and one commit per accepted win. |
| [runtime forensics](./skills/poteto-mode/playbooks/runtime-forensics.md) | diagnose a live symptom (leak, idle-cpu spin, glitch) from instrumentation. |
| [trace forensics](./skills/poteto-mode/playbooks/trace-forensics.md) | diagnose a captured profiling artifact (cpuprofile, trace, spindump, heap snapshot). |
| [feature](./skills/poteto-mode/playbooks/feature.md) | new or changed behavior, built from a named data shape. |
| [refactoring](./skills/poteto-mode/playbooks/refactoring.md) | a behavior-preserving change to structure or shape. |
| [prototype](./skills/poteto-mode/playbooks/prototype.md) | a throwaway sketch to make a design or behavioral decision cheaply, or to settle an empirical fork by observing it. |
| [visual parity](./skills/poteto-mode/playbooks/visual-parity.md) | pixel-exact ui equivalence between two implementations. |
| [authoring a skill](./skills/poteto-mode/playbooks/authoring-a-skill.md) | writing or editing a SKILL.md. |
| [eval](./skills/poteto-mode/playbooks/eval.md) | test how a skill or prompt change affects agent behavior, blinded. |
| [babysit](./skills/poteto-mode/playbooks/babysit.md) | drive a pr or a stack to merge-ready: conflicts, review threads, ci. |
| [shipping](./skills/poteto-mode/playbooks/shipping.md) | independently verify a green stack, then land the contiguous verified run bottom-up. |
| [autonomous run](./skills/poteto-mode/playbooks/autonomous-run.md) | drive a long task to completion without stopping. |
| [autopilot-full](./skills/poteto-mode/playbooks/autopilot-full.md) | run independent prs to merged with one owner per pr. a swarm verifies each code-ready head, and every later change to the patch gets a fresh check. |
| [autopilot-stack](./skills/poteto-mode/playbooks/autopilot-stack.md) | autopilot-full without the merge. build and verify prs for the operator to review and land, stacking a pr only on a pr it builds on. |
| [session pickup](./skills/poteto-mode/playbooks/session-pickup.md) | resume or take over a prior agent's in-flight work. |
| [pause safely](./skills/poteto-mode/playbooks/pause-safely.md) | suspend in-flight work cleanly so it can be resumed later. |
| [multi-phase plan](./skills/poteto-mode/playbooks/multi-phase-plan.md) | work that spans phases or stacked PRs. |
| [worktree cleanup](./skills/poteto-mode/playbooks/worktree-cleanup.md) | reclaim disk by pruning merged or abandoned worktrees and stale simulators, safety-gated. |
| [opening a pr](./skills/poteto-mode/playbooks/opening-a-pr.md) | open a ready pr from small ordered commits with a conventional commits title and a briefing-style body. invoked at the end of every other playbook. |

</details>

When delegating to a worker inside `/poteto-mode`, the coordinator opens the worker brief with `Read <path>/worker.md and <path>/SKILL.md before anything else.` so worker rules ([`worker.md`](./skills/poteto-mode/worker.md)) and engineering principles travel cleanly across any host without requiring a host-specific agent wrapper.

## Skills

[`/poteto-mode`](./skills/poteto-mode/SKILL.md) runs most of these when a step needs them (`why`, `architect`, `arena`, `swarm`, `interrogate`, `unslop`, `no-comments`, `technical-writing`, `tdd`, and the principles). Invoke any skill directly when you want just that workflow:

<details>
<summary>all 34 workflow and tool skills</summary>

| skill | use it when |
|---|---|
| [`/poteto-mode`](./skills/poteto-mode/SKILL.md) | default entry point for any non-trivial task. |
| [`/poteto-help`](./skills/poteto-help/SKILL.md) | you're unsure which skill, playbook, or principle fits. |
| [`/in-your-own-words`](./skills/in-your-own-words/SKILL.md) | you want the agent to play back your goal and the problem before it starts. |
| [`/sharpen`](./skills/sharpen/SKILL.md) | you want a prompt made deeper, not bigger, before you send it. |
| [`/reframe`](./skills/reframe/SKILL.md) | you want expert vocabulary and analogies from neighboring fields before building. |
| [`/how`](./skills/how/SKILL.md) | you want a walkthrough of how a subsystem works. |
| [`/why`](./skills/why/SKILL.md) | you want to know why something was built this way, cited from commit and PR history. |
| [`/recall`](./skills/recall/SKILL.md) | you're starting or resuming work and want recent context rebuilt into a tight brief. |
| [`/ketchup`](./skills/ketchup/SKILL.md) | you want what changed in this session since your last message, plus waiting decisions. |
| [`/ketchup-video`](./skills/ketchup-video/SKILL.md) | you want the `/ketchup` catch-up as a short subtitled video of slides. |
| [`/blast-radius`](./skills/blast-radius/SKILL.md) | you have a small-looking change and want to know what else it could break, proven by a run. |
| [`/architect`](./skills/architect/SKILL.md) | you're about to write code across a function boundary and want types and module shape settled first. |
| [`/arena`](./skills/arena/SKILL.md) | you want N parallel attempts at the same brief, then pick a base and graft the best parts. |
| [`/swarm`](./skills/swarm/SKILL.md) | you want N parallel workers across slices or races, then one consolidated report. |
| [`/interrogate`](./skills/interrogate/SKILL.md) | you have a diff and want independent adversaries to try to break it, keeping only proven findings. |
| [`/automate-me`](./skills/automate-me/SKILL.md) | you want your own `-mode` skill drafted from how you work. |
| [`/reflect`](./skills/reflect/SKILL.md) | a task landed and you want durable lessons turned into skill edits. |
| [`/correct`](./skills/correct/SKILL.md) | you keep correcting agents for the same mistake and want to eliminate it structurally. |
| [`/no-prose`](./skills/no-prose/SKILL.md) | you want to cut agent-facing markdown bloat via code checks and blinded ablation. |
| [`/teach`](./skills/teach/SKILL.md) | you want to deeply understand a change or subsystem, built up diagram by diagram. |
| [`/tdd`](./skills/tdd/SKILL.md) | you're fixing a bug with a cheap local test path: failing test first, then fix. |
| [`/benchmark-checklist`](./skills/benchmark-checklist/SKILL.md) | you measured a speedup or regression and want to vet the number before reporting it. |
| [`/no-comments`](./skills/no-comments/SKILL.md) | strip unnecessary comments before review using an independent reviewer ([Comment Sicko](./skills/no-comments/references/comment-sicko.md)). |
| [`/typescript-best-practices`](./skills/typescript-best-practices/SKILL.md) | you're reading or editing TypeScript and want type-system discipline grounded in concrete syntax. |
| [`/figure-it-out`](./skills/figure-it-out/SKILL.md) | no narrow playbook fits; design a rigorous, auditable workflow before writing code. |
| [`/show-me-your-work`](./skills/show-me-your-work/SKILL.md) | you want a reviewable TSV decision trail for long or unattended runs. |
| [`/create-verification-skill`](./skills/create-verification-skill/SKILL.md) | your project has no scripted way to drive the real app and prove behavior. |
| [`/maintain-verification-skill`](./skills/maintain-verification-skill/SKILL.md) | your verification skill's feature map has drifted from the app. |
| [`/create-formal-verification-skill`](./skills/create-formal-verification-skill/SKILL.md) | tests can't reach a race, retry, or invariant; formally verify one property and keep a rerun skill. |
| [`/maintain-formal-verification-skill`](./skills/maintain-formal-verification-skill/SKILL.md) | code covered by formal verification changed; reconcile drift vs real bugs. |
| [`/statechart`](./skills/statechart/SKILL.md) | render a TLA+ model or Lean 4 proof as Mermaid with shortest paths to broken rules or gaps. |
| [`/unslop`](./skills/unslop/SKILL.md) | clean AI tells and filler out of prose. |
| [`/bro`](./skills/bro/SKILL.md) | restate the last message in plain everyday language. |
| [`/technical-writing`](./skills/technical-writing/SKILL.md) | layered documentation standard (Diátaxis + Google developer style + STE + Global English). |

</details>

## Principles

Twenty-four standalone `principle-*` skills indexed by `poteto-mode`:

<details>
<summary>all 24 principles</summary>

| principle | group | rule |
|---|---|---|
| [laziness-protocol](./skills/principle-laziness-protocol/SKILL.md) | core | Bias toward deletion and the smallest change that solves the problem. |
| [foundational-thinking](./skills/principle-foundational-thinking/SKILL.md) | core | Get core types, data structures, and shared-state boundaries right before writing logic. |
| [redesign-from-first-principles](./skills/principle-redesign-from-first-principles/SKILL.md) | core | Redesign as if the requirement had been foundational from day one, instead of bolting it on. |
| [attack-the-premise](./skills/principle-attack-the-premise/SKILL.md) | core | When two or more fixes sharing one premise fail the same gate, test the premise directly. |
| [subtract-before-you-add](./skills/principle-subtract-before-you-add/SKILL.md) | core | Remove dead weight, redundant validators, and stub references first, then build on the simpler base. |
| [minimize-reader-load](./skills/principle-minimize-reader-load/SKILL.md) | core | Collapse one-caller wrappers and shrink hidden mutable state. |
| [outcome-oriented-execution](./skills/principle-outcome-oriented-execution/SKILL.md) | core | Converge on the target architecture; don't preserve throwaway compatibility states. |
| [experience-first](./skills/principle-experience-first/SKILL.md) | core | Choose user delight over implementation convenience; ship fewer polished features over more rough ones. |
| [exhaust-the-design-space](./skills/principle-exhaust-the-design-space/SKILL.md) | core | Build 2-3 competing prototypes and compare side by side before committing. |
| [build-the-lever](./skills/principle-build-the-lever/SKILL.md) | core | Build the script, codemod, generator, or verification check that does or proves the work. |
| [model-the-domain](./skills/principle-model-the-domain/SKILL.md) | architecture | Encode the domain in a structure instead of scattered conditionals. |
| [boundary-discipline](./skills/principle-boundary-discipline/SKILL.md) | architecture | Concentrate guards at system boundaries; trust internal types and keep business logic pure. |
| [type-system-discipline](./skills/principle-type-system-discipline/SKILL.md) | architecture | Make illegal states unrepresentable, brand primitives, parse external data at boundaries. |
| [make-operations-idempotent](./skills/principle-make-operations-idempotent/SKILL.md) | architecture | Converge to the same end state regardless of partial prior runs. |
| [migrate-callers-then-delete-legacy-apis](./skills/principle-migrate-callers-then-delete-legacy-apis/SKILL.md) | architecture | Migrate callers and delete the old API in the same wave instead of preserving shims. |
| [separate-before-serializing-shared-state](./skills/principle-separate-before-serializing-shared-state/SKILL.md) | architecture | Eliminate shared mutable state first; serialize structurally only for a real invariant. |
| [prove-it-works](./skills/principle-prove-it-works/SKILL.md) | verification | Verify against the real artifact, not a proxy, self-report, or "it compiles". |
| [fix-root-causes](./skills/principle-fix-root-causes/SKILL.md) | verification | Trace each symptom back to the first place the system went wrong and fix it there. |
| [sequence-verifiable-units](./skills/principle-sequence-verifiable-units/SKILL.md) | verification | Break work into small units that each end in a verifiable check before advancing. |
| [test-behavior-not-implementation](./skills/principle-test-behavior-not-implementation/SKILL.md) | verification | Assert what users observe so tests catch behavior regressions without breaking on refactors. |
| [explain-the-number](./skills/principle-explain-the-number/SKILL.md) | verification | Find what limits a measured number and rule out measuring the wrong work before trusting it. |
| [guard-the-context-window](./skills/principle-guard-the-context-window/SKILL.md) | delegation | Route bulk reads and analysis to subagents; keep concise summaries in the main thread. |
| [never-block-on-the-human](./skills/principle-never-block-on-the-human/SKILL.md) | delegation | Proceed on reversible work and let the human course-correct; pause only for irreversible actions. |
| [encode-lessons-in-structure](./skills/principle-encode-lessons-in-structure/SKILL.md) | meta | Encode recurring rules as lints, types, metadata flags, or scripts instead of more prose. |

</details>

## License

MIT
