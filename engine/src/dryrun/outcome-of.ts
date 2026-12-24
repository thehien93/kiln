import type { Outcome } from "./score.ts";

/**
 * The part of `EvaluateHeadResult` (engine/src/evaluate/head.ts, #26 part B, PR #139) that scoring reads. It is written as a
 * subset because that type is not on main yet; once it is, `EvaluateHeadResult` must be assignable to this, which the
 * `outcome-of.test.ts` header says how to check and which was checked against the draft's head.
 */
export type EvaluateResultLike =
  | { kind: "verdict"; verdict: { decision: "accept" | "reject" } }
  | { kind: "app_failed"; failure: { stage: string; reason: string } };

export function outcomeOf(r: EvaluateResultLike): Outcome {
  if (r.kind === "verdict") return { kind: "verdict", decision: r.verdict.decision };
  return { kind: "no_verdict", reason: `the app did not start at ${r.failure.stage}: ${r.failure.reason}` };
}
