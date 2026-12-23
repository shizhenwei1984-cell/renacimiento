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

/**
 * Immutable WorkerContext containing strictly worker-local paths (zero coordinator or ledger paths).
 */
export function createWorkerContext({
  adapterId,
  runId,
  seatId,
  attemptId = 1,
  workerCoreRoot,
  bundleRevision,
}) {
  if (!adapterId || !runId || !seatId || !workerCoreRoot) {
    throw new Error("WorkerContext requires adapterId, runId, seatId, and workerCoreRoot");
  }
  return Object.freeze({
    adapterId,
    runId,
    seatId,
    attemptId,
    workerCoreRoot,
    bundleRevision: bundleRevision ?? null,
  });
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
  workerContext = null,
  workerCoreRoot = workerContext?.workerCoreRoot,
  goal,
  authority,
  sourceIdentity,
  reportInstructions = "Submit an explicit terminal report with PASS, ISSUES, or BLOCKED plus evidence.",
}) {
  const recursionClause =
    authority?.recursion === "authorized_same_contract"
      ? "Nested delegation is authorized only under the coordinator's identical batch contract."
      : "Recursion is forbidden: do not spawn subagents or delegate further tasks (supersedes generic nested-agent lines in worker.md).";

  const contextClause = workerContext
    ? `WorkerContext: adapter=${workerContext.adapterId} run=${workerContext.runId} seat=${workerContext.seatId} attempt=${workerContext.attemptId}${workerContext.bundleRevision ? ` revision=${workerContext.bundleRevision}` : ""}`
    : "";

  const selfCheckClause = sourceIdentity
    ? `Mandatory first step (read-only): verify your worker-local git root, HEAD (${sourceIdentity.headSha}), and sourceDigest (${sourceIdentity.sourceDigest})${sourceIdentity.snapshotId ? ` / snapshotId (${sourceIdentity.snapshotId})` : ""} before any edit or substantive review. If mismatched or shared with caller, stop immediately and report BLOCKED.`
    : "";

  return {
    persona: "worker",
    workerContext,
    prompt: [
      contextClause,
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
 * - In armKind="control_zero_skills", requires strictly ZERO injected AND candidate-visible skills
 * - Enforces all 10 eval.md exclusion tokens across visible files, paths, prompts, and injected context
 * - Keeps all settlement/batch metadata strictly out-of-band
 */
export function buildBlindedCandidateBrief({
  armKind = "treatment",
  organicPrompt,
  visiblePaths = [],
  injectedSkills = [],
  candidateVisibleSkills = undefined,
  skillSuppressionProven = undefined,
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

  if (skillSuppressionProven === false || candidateVisibleSkills === null) {
    return {
      status: "BLOCKED",
      code: "BLINDING_TRANSPORT_LEAK",
      reason: "Candidate-visible skill suppression is unproven or inventory is unknown",
      violations: [],
    };
  }

  const violations = [];
  violations.push(...findBlindingViolations("prompt", organicPrompt));
  violations.push(...findBlindingViolations("branch", branchName));
  for (const p of visiblePaths) {
    violations.push(...findBlindingViolations(`path:${p}`, p));
  }

  const allSkills = [
    ...injectedSkills.map((s) => ({ loc: `injected:${s}`, name: s })),
    ...(Array.isArray(candidateVisibleSkills)
      ? candidateVisibleSkills.map((s) => ({ loc: `visible:${s}`, name: s }))
      : []),
  ];

  if (armKind === "control_zero_skills" && allSkills.length > 0) {
    for (const s of allSkills) {
      violations.push({ location: s.loc, token: "zero_skills_control_violation" });
    }
  }

  for (const s of allSkills) {
    violations.push(...findBlindingViolations(s.loc, s.name));
    if (s.name.includes("poteto-mode") || s.name.includes("worker.md")) {
      violations.push({ location: s.loc, token: "unconditional_worker_kickoff" });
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

  return {
    status: "OK",
    persona: "blinded_candidate",
    armKind,
    prompt: organicPrompt,
    injectedSkills: [...injectedSkills],
    outOfBandMeta,
  };
}
