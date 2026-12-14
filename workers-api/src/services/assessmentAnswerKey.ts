// Answer key for candidate skills checks.
// Source of truth for question text/options lives in the SPA
// (artifacts/swiftjob-systems/src/lib/assessmentTracks.ts); only the
// grading data is mirrored here so the SERVER computes the score from the
// submitted responses instead of trusting a client-supplied number.
// If questions change in the frontend, update this map to match.

export const ASSESSMENT_ANSWER_KEY: Record<string, Record<string, number>> = {
  office: {
    "office-1": 0,
    "office-2": 2,
    "office-3": 2,
    "office-4": 1,
    "office-5": 0,
    "office-6": 1,
  },
  technical: {
    "tech-1": 1,
    "tech-2": 2,
    "tech-3": 3,
    "tech-4": 2,
    "tech-5": 1,
    "tech-6": 1,
  },
  analytical: {
    "ana-1": 1,
    "ana-2": 1,
    "ana-3": 1,
    "ana-4": 1,
    "ana-5": 0,
    "ana-6": 1,
  },
  creative: {
    "cre-1": 2,
    "cre-2": 0,
    "cre-3": 3,
    "cre-4": 1,
    "cre-5": 0,
    "cre-6": 1,
  },
};

// Grades MCQ answers against the track key. Unknown tracks/answers score 0.
export function gradeAssessment(
  track: string,
  responses: unknown,
): { score: number; maxScore: number } {
  const key = ASSESSMENT_ANSWER_KEY[track];
  if (!key) return { score: 0, maxScore: 0 };

  let mcq: Record<string, unknown> = {};
  try {
    if (
      responses &&
      typeof responses === "object" &&
      !Array.isArray(responses)
    ) {
      const obj = responses as Record<string, unknown>;
      if (obj.mcq && typeof obj.mcq === "object" && !Array.isArray(obj.mcq)) {
        mcq = obj.mcq as Record<string, unknown>;
      }
    }
  } catch {
    mcq = {};
  }

  const ids = Object.keys(key);
  const maxScore = ids.length;
  let score = 0;
  for (const id of ids) {
    // Strict equality on number — string/undefined answers never match.
    if (mcq[id] === key[id]) score += 1;
  }
  return { score, maxScore };
}

/**
 * Validate/normalize submitted responses against the track key. Returns
 * only known question ids with in-range integer choices (foreign keys are
 * dropped), plus a bounded scenario string — or null when the shape is
 * invalid (submit additionally requires every question answered).
 */
export function normalizeAssessmentResponses(
  track: string,
  responses: unknown,
  options: { requireComplete: boolean },
): { mcq: Record<string, number>; scenario: string } | null {
  const key = ASSESSMENT_ANSWER_KEY[track];
  if (!key) return null;
  if (!responses || typeof responses !== "object" || Array.isArray(responses)) {
    return null;
  }
  const obj = responses as Record<string, unknown>;
  const rawMcq =
    obj.mcq && typeof obj.mcq === "object" && !Array.isArray(obj.mcq)
      ? (obj.mcq as Record<string, unknown>)
      : {};
  const ids = Object.keys(key);
  const mcq: Record<string, number> = {};
  for (const id of ids) {
    const value = rawMcq[id];
    if (value === undefined) {
      if (options.requireComplete) return null;
      continue;
    }
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < 0 ||
      value > 3
    ) {
      return null;
    }
    mcq[id] = value;
  }
  if (options.requireComplete && Object.keys(mcq).length !== ids.length) {
    return null;
  }
  if (obj.scenario !== undefined && typeof obj.scenario !== "string") {
    return null;
  }
  const scenario = typeof obj.scenario === "string" ? obj.scenario : "";
  if (scenario.length > 4000) return null;
  return { mcq, scenario };
}

/** Typing results are client-collected; accept only bounded numerics. */
export function sanitizeTyping(
  value: unknown,
): { wpm: number; accuracyPct: number; seconds: number } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const t = value as Record<string, unknown>;
  const wpm = Number(t.wpm);
  const accuracyPct = Number(t.accuracyPct);
  const seconds = Number(t.seconds);
  if (
    !Number.isFinite(wpm) ||
    wpm < 0 ||
    wpm > 300 ||
    !Number.isFinite(accuracyPct) ||
    accuracyPct < 0 ||
    accuracyPct > 100 ||
    !Number.isFinite(seconds) ||
    seconds < 0 ||
    seconds > 600
  ) {
    return null;
  }
  return { wpm, accuracyPct, seconds };
}
