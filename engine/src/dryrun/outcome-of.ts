import { ContractError, loadTask, loadVerdict } from "../contract/index.ts";
import type { EvaluateHeadResult } from "../evaluate/index.ts";
import type { Outcome } from "./score.ts";

/** What a case run must give back: the real result of `evaluateHead`. The compiler checks the evaluator module's type against it. */
export type EvaluateResult = EvaluateHeadResult;

const none = (reason: string): Outcome => ({ kind: "no_verdict", reason });

/**
 * Reads one result for one case. Everything that is not a well-formed verdict for exactly this task and this head is
 * "no verdict": the verdict goes through the engine's own loader (schema, `task_id`, `head_sha`, consistency of the decision
 * with the criteria), so a verdict for another head or one without a decision is never scored as a catch or an accept.
 */
export function outcomeOf(result: unknown, c: { taskYaml: string; headSha: string }): Outcome {
  if (typeof result !== "object" || result === null) return none("the evaluator returned no result");
  const r = result as { kind?: unknown; verdict?: unknown; failure?: { stage?: unknown; reason?: unknown } };
  if (r.kind === "app_failed") {
    const f = r.failure ?? {};
    return none(`the app did not start at ${typeof f.stage === "string" ? f.stage.slice(0, 40) : "?"}: ${typeof f.reason === "string" ? f.reason.slice(0, 200) : "?"}`);
  }
  if (r.kind !== "verdict") return none("the result is neither a verdict nor an app failure");
  try {
    const v = loadVerdict(JSON.stringify(r.verdict ?? null), { task: loadTask(c.taskYaml), expectedHeadSha: c.headSha });
    return { kind: "verdict", decision: v.decision };
  } catch (e) {
    if (e instanceof ContractError) return none(`the verdict is not valid for this case: ${e.message.slice(0, 200)}`);
    throw e;
  }
}
