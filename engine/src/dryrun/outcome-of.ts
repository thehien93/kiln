import type { EvaluateHeadResult } from "../evaluate/index.ts";
import type { Outcome } from "./score.ts";

/** What scoring reads of the real result (`evaluateHead`, engine/src/evaluate/head.ts). The compiler checks that `EvaluateHeadResult` is assignable to it. */
export type EvaluateResultLike =
  | { kind: "verdict"; verdict: { decision: "accept" | "reject" } }
  | { kind: "app_failed"; failure: { stage: string; reason: string } };

/** Compile-time proof that the real type fits (no run-time cost). */
export const assertFits = (r: EvaluateHeadResult): EvaluateResultLike => r;

export function outcomeOf(r: EvaluateResultLike): Outcome {
  if (r.kind === "verdict") return { kind: "verdict", decision: r.verdict.decision };
  return { kind: "no_verdict", reason: `the app did not start at ${r.failure.stage}: ${r.failure.reason}` };
}
