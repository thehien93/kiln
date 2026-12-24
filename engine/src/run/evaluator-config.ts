import type { Project } from "../contract/index.ts";
import { assertEvaluatorDiffers, EvaluateFailure } from "../evaluate/index.ts";

/** The only runtime the evaluator CLI supports (evaluate/config.ts builds a `claude` argv). */
export const EVALUATOR_RUNTIME = "claude";
export const EVALUATOR_KEY_NAME = "ANTHROPIC_API_KEY";

export type EvaluatorProblem = { code: "evaluator_missing" | "evaluator_runtime" | "evaluator_same_model" | "evaluator_key_missing" | "evaluator_app_missing"; message: string };

/**
 * What a task needs before any paid call (spec 6.3): `agents.evaluate`, on the runtime the evaluator supports, a model that
 * may not be the model of the implementer or the planner, and its key. Pure: `kiln run` refuses on the first problem, `kiln
 * doctor` prints all of them. The key is only tested for presence, and its value is never in a message.
 */
export function evaluatorProblems(project: Project, env: Readonly<Record<string, string | undefined>>): EvaluatorProblem[] {
  const { implement, evaluate, plan } = project.agents;
  if (evaluate === undefined) {
    return [{
      code: "evaluator_missing",
      message: `agents.evaluate is missing in .kiln/project.yaml: a task cannot be accepted without an evaluator. Add \`evaluate: { runtime: ${EVALUATOR_RUNTIME}, model: <a model other than ${implement.model}> }\` under agents`,
    }];
  }
  const out: EvaluatorProblem[] = [];
  const { start, healthcheck } = project.commands;
  if (project.workspace?.ports?.["app"] === undefined) {
    out.push({ code: "evaluator_app_missing", message: "workspace.ports.app is missing in .kiln/project.yaml: the evaluator reaches the app on that port" });
  }
  if (start === undefined || start === "" || healthcheck === undefined || healthcheck === "") {
    out.push({ code: "evaluator_app_missing", message: "commands.start and commands.healthcheck are missing in .kiln/project.yaml: the evaluator grades a running app, so both are needed" });
  }
  if (evaluate.runtime !== EVALUATOR_RUNTIME) out.push({ code: "evaluator_runtime", message: `agents.evaluate runtime ${evaluate.runtime} is not supported: the evaluator runs on ${EVALUATOR_RUNTIME}` });
  const others = [implement, ...(plan === undefined ? [] : [plan])].map((a) => ({ runtime: a.runtime, model: a.model }));
  try {
    assertEvaluatorDiffers({ runtime: evaluate.runtime, model: evaluate.model }, others);
  } catch (e) {
    if (!(e instanceof EvaluateFailure)) throw e;
    out.push({ code: "evaluator_same_model", message: `agents.evaluate must be a different model from agents.implement${plan === undefined ? "" : " and agents.plan"}: ${e.message}` });
  }
  const key = env[EVALUATOR_KEY_NAME];
  if (evaluate.runtime === EVALUATOR_RUNTIME && (key === undefined || key === "")) {
    out.push({ code: "evaluator_key_missing", message: `set ${EVALUATOR_KEY_NAME}: the evaluator needs a spend-limited ${EVALUATOR_RUNTIME} model key` });
  }
  return out;
}
