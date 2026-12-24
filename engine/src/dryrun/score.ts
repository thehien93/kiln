import type { Labels } from "./labels.ts";

/** What one evaluation gave, reduced to what the exit criteria need. A subset of `EvaluateHeadResult` of #26 part B (see `outcome-of.ts`). */
export type Outcome =
  | { kind: "verdict"; decision: "accept" | "reject" }
  /** No verdict: the app did not start, or the evaluation failed. It is neither a catch nor a pass. */
  | { kind: "no_verdict"; reason: string };

export type CaseScore = { id: string; label: "seeded" | "clean"; outcome: Outcome; result: "caught" | "missed" | "accepted" | "wrongly_rejected" | "no_verdict" };

export type Score = {
  cases: readonly CaseScore[];
  caught: number;
  missed: number;
  wronglyRejected: number;
  noVerdict: number;
  /** `met`: at least 4 of 5 seeded caught, at most 1 of 5 clean rejected, and every case had a verdict. */
  criteria: "met" | "not_met" | "incomplete";
  /** The labels are only proposed: the result is provisional whatever the numbers say. */
  provisional: boolean;
};

export const MIN_CAUGHT = 4;
export const MAX_WRONG_REJECTS = 1;

function resultOf(label: "seeded" | "clean", o: Outcome): CaseScore["result"] {
  if (o.kind === "no_verdict") return "no_verdict";
  if (label === "seeded") return o.decision === "reject" ? "caught" : "missed";
  return o.decision === "reject" ? "wrongly_rejected" : "accepted";
}

/**
 * The exit criteria of spec 11 / #28. A case without a verdict is counted on its own and makes the whole run `incomplete`
 * (never `met`, and never `not_met` either: nothing was learned about it). Every labelled case needs an outcome, and an
 * outcome for an id that is not labelled is an error: a typo must not drop a case.
 */
export function scoreSet(labels: Labels, results: readonly { id: string; outcome: Outcome }[]): Score {
  const ids = new Set(labels.cases.map((c) => c.id));
  const outcomes = new Map<string, Outcome>();
  for (const { id, outcome } of results) {
    if (!ids.has(id)) throw new Error(`outcome for an unlabelled case: ${id.slice(0, 40)}`);
    if (outcomes.has(id)) throw new Error(`two results for ${id}`);
    outcomes.set(id, outcome);
  }
  const cases: CaseScore[] = labels.cases.map((c) => {
    const outcome = outcomes.get(c.id);
    if (outcome === undefined) throw new Error(`no outcome for ${c.id}`);
    return { id: c.id, label: c.label, outcome, result: resultOf(c.label, outcome) };
  });
  const count = (r: CaseScore["result"]): number => cases.filter((c) => c.result === r).length;
  const caught = count("caught");
  const wrong = count("wrongly_rejected");
  const noVerdict = count("no_verdict");
  const criteria = noVerdict > 0 ? "incomplete" : caught >= MIN_CAUGHT && wrong <= MAX_WRONG_REJECTS ? "met" : "not_met";
  return { cases, caught, missed: count("missed"), wronglyRejected: wrong, noVerdict, criteria, provisional: labels.status !== "confirmed" };
}

export function formatScore(s: Score): string {
  const lines = s.cases.map((c) => `${c.id}  ${c.label.padEnd(6)}  ${c.result}${c.outcome.kind === "no_verdict" ? ` (${c.outcome.reason.slice(0, 120).replace(/[\u0000-\u001f\u007f]/g, "?")})` : ""}`);
  lines.push(`seeded caught: ${s.caught}/5 (need at least ${MIN_CAUGHT})`);
  lines.push(`clean wrongly rejected: ${s.wronglyRejected}/5 (at most ${MAX_WRONG_REJECTS})`);
  if (s.noVerdict > 0) lines.push(`cases without a verdict: ${s.noVerdict}`);
  lines.push(`exit criteria: ${s.criteria}${s.provisional ? " (PROVISIONAL: the labels are only proposed, no person has confirmed them)" : ""}`);
  return lines.join("\n");
}
