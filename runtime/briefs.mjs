export const BLINDED_EVAL_BANNED_WORDS = Object.freeze([
  "eval",
  "test",
  "judge",
  "experiment",
  "rubric",
  "score",
  "compare",
  "benchmark",
  "candidate",
  "arena",
]);

function findBlindingViolations(label, text) {
  const violations = [];
  if (!text) return violations;
  const lower = text.toLowerCase();
  for (const token of BLINDED_EVAL_BANNED_WORDS) {
    const re = new RegExp(`(?<![a-z0-9])${token}(?![a-z0-9])`, "i");
    if (re.test(lower)) {
      violations.push({ location: label, token });
    }
  }
  return violations;
}

export function buildCoordinatorBrief({ entryContext, goal, phaseId }) {
  return {
    persona: "coordinator",
    entryContext,
    prompt: [
      `EntryContext: adapter=${entryContext.adapterId}@${entryContext.adapterVersion} root=${entryContext.canonicalCoreRoot}`,
      `Phase: ${phaseId}`,
      `Goal: ${goal}`,
    ].join("\n"),
  };
}

export function buildWorkerBrief({
  workerCoreRoot,
  goal,
  authority,
  sourceIdentity,
  reportInstructions = "Submit an explicit terminal report with PASS, ISSUES, or BLOCKED plus evidence.",
}) {
  const recursionClause =
    authority?.recursion === "authorized_same_contract"
      ? "Nested delegation is authorized only under the coordinator's identical batch contract."
      : "Recursion is forbidden: do not spawn subagents or delegate further tasks (supersedes generic nested-agent lines in worker.md).";

  const selfCheckClause = sourceIdentity
    ? `Mandatory first step (read-only): verify your worker-local git root, HEAD (${sourceIdentity.headSha}), and sourceDigest (${sourceIdentity.sourceDigest})${sourceIdentity.snapshotId ? ` / snapshotId (${sourceIdentity.snapshotId})` : ""} before any edit or substantive review. If mismatched or shared with caller, stop immediately and report BLOCKED.`
    : "";

  return {
    persona: "worker",
    prompt: [
      `Read ${workerCoreRoot}/skills/poteto-mode/worker.md and ${workerCoreRoot}/skills/poteto-mode/SKILL.md before anything else.`,
      `Goal: ${goal}`,
      `Authority: mode=${authority?.mode ?? "write_isolated"}, enforcement=${authority?.enforcement ?? "preventive_before_release"}`,
      recursionClause,
      selfCheckClause,
      reportInstructions,
    ]
      .filter(Boolean)
      .join("\n\n"),
  };
}

/**
 * Blinded Candidate has explicit precedence over generic worker kickoff:
 * - Suppresses poteto-mode/SKILL.md and worker.md injection (preserving zero-skills controls)
 * - Enforces all 10 eval.md exclusion tokens across visible files, paths, prompts, and injected context
 * - Keeps all settlement/batch metadata strictly out-of-band
 */
export function buildBlindedCandidateBrief({
  organicPrompt,
  visiblePaths = [],
  injectedSkills = [],
  branchName = "",
  transportCanHideMetadata,
  outOfBandMeta = null,
}) {
  if (transportCanHideMetadata !== true) {
    return {
      status: "BLOCKED",
      code: "BLINDING_TRANSPORT_LEAK",
      reason: "Active ADE transport cannot hide reporting/dispatch metadata from the blinded candidate prompt",
      violations: [],
    };
  }

  const violations = [];
  violations.push(...findBlindingViolations("prompt", organicPrompt));
  violations.push(...findBlindingViolations("branch", branchName));
  for (const p of visiblePaths) {
    violations.push(...findBlindingViolations(`path:${p}`, p));
  }
  for (const s of injectedSkills) {
    violations.push(...findBlindingViolations(`skill:${s}`, s));
    if (s.includes("poteto-mode") || s.includes("worker.md")) {
      violations.push({ location: `skill:${s}`, token: "unconditional_worker_kickoff" });
    }
  }

  if (violations.length > 0) {
    return {
      status: "BLOCKED",
      code: "BLINDING_CONTAMINATION",
      reason: `Blinded candidate failed exclusion checks (${violations.length} violation(s))`,
      violations,
    };
  }

  // Note: intentionally pure organic prompt with zero worker.md/SKILL.md/batch metadata
  return {
    status: "OK",
    persona: "blinded_candidate",
    prompt: organicPrompt,
    injectedSkills: [...injectedSkills],
    outOfBandMeta,
  };
}
