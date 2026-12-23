const VALID_VERDICTS = new Set(["PASS", "ISSUES", "BLOCKED", "FAILED"]);
const REPORT_FENCE_RE = /```renacimiento-report\s*\n([\s\S]*?)\n```/g;

/**
 * Extracts and validates the uniform fenced `renacimiento-report` JSON envelope.
 * Host exit 0 without a valid correlated report settles as FAILED (REPORT_MISSING, exit 1).
 */
export function parseWorkerReport(text, expected = {}) {
  if (typeof text !== "string" || !text.trim()) {
    return { ok: false, code: "REPORT_MISSING", cliExit: 1, reason: "Empty worker output" };
  }

  const matches = [...text.matchAll(REPORT_FENCE_RE)];
  if (matches.length !== 1) {
    return {
      ok: false,
      code: "REPORT_MISSING",
      cliExit: 1,
      reason: matches.length === 0 ? "Missing renacimiento-report block" : `Multiple (${matches.length}) renacimiento-report blocks found`,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(matches[0][1]);
  } catch (err) {
    return { ok: false, code: "REPORT_MISSING", cliExit: 1, reason: `Malformed report JSON: ${err.message}` };
  }

  if (parsed.schema !== "renacimiento.report/1") {
    return { ok: false, code: "REPORT_MISSING", cliExit: 1, reason: `Invalid report schema "${parsed.schema}"` };
  }
  if (!VALID_VERDICTS.has(parsed.verdict)) {
    return { ok: false, code: "REPORT_MISSING", cliExit: 1, reason: `Invalid verdict "${parsed.verdict}"` };
  }
  if (expected.seatId && parsed.seatId !== expected.seatId) {
    return {
      ok: false,
      code: "REPORT_MISSING",
      cliExit: 1,
      reason: `Report seatId mismatch: expected "${expected.seatId}", got "${parsed.seatId}"`,
    };
  }
  if (expected.attemptId !== undefined && parsed.attemptId !== expected.attemptId) {
    return {
      ok: false,
      code: "REPORT_MISSING",
      cliExit: 1,
      reason: `Report attemptId mismatch: expected ${expected.attemptId}, got ${parsed.attemptId}`,
    };
  }

  return {
    ok: true,
    code: null,
    cliExit: 0,
    report: {
      schema: parsed.schema,
      seatId: parsed.seatId,
      attemptId: parsed.attemptId,
      verdict: parsed.verdict,
      evidence: parsed.evidence ?? {},
      artifacts: Array.isArray(parsed.artifacts) ? parsed.artifacts : [],
      summary: parsed.summary ?? null,
    },
  };
}
