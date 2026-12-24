import type { Task, Verdict } from "../contract/index.ts";
import type { ProjectGit } from "../git/index.ts";
import type { Slot } from "../workspace/index.ts";
import { buildEvaluatorArgv, renderMcpConfig, renderPlaywrightConfig, renderSettings } from "./config.ts";
import type { EvaluatorKit } from "./config.ts";
import type { WalkLimits } from "./container.ts";
import type { EvalBox } from "./container.ts";
import { makeFileList } from "./filelist.ts";
import { assertEvaluatorDiffers } from "./models.ts";
import type { AgentIdentity } from "./models.ts";
import { runIsolated, settle } from "./isolated.ts";
import { readVerdict } from "./run-cli.ts";
import type { CliOutput } from "./run-cli.ts";
import type { ExecFn } from "../adapters/agent/index.ts";
export type { AppFailure, AppHandle, AppPlan, AppResult, AppStage, AppStartOptions } from "./app.ts";

export type EvaluatorRunInput = {
  project: ProjectGit;
  slot: Slot;
  /** Image built by `ensureEvalImage`. */
  image: string;
  task: Task;
  /** Branch the mirror is published from when it lacks `headSha`. */
  baseBranch: string;
  headSha: string;
  /** The evaluator's own (runtime, model). */
  evaluator: AgentIdentity;
  /**
   * The (runtime, model) of EVERY implement run of this task. An empty list is refused: with no list the comparison
   * proves nothing. The caller (#27) takes them from the engine's own records of the runs it started, never from a
   * handoff or a verdict: those fields are written by the agent being checked.
   */
  implementers: readonly AgentIdentity[];
  kit: EvaluatorKit;
  /** The origin of the graded app on the slot network, `http://kiln-app:<port>`. */
  appOrigin: string;
  /** The brief (stdin) and the text appended to the system prompt: the project's instruction files as of BASE. */
  brief: string;
  systemPrompt: string;
  /** Key for apiKeyHelper. It goes into one file in the HOME tmpfs and nowhere else. */
  apiKey: string;
  budgetUsd: number;
  timeoutMs: number;
  stallMs: number;
  /** Tests: change the argv (for a fake CLI). Production passes nothing. */
  prepareArgv?: (argv: string[]) => string[];
  /** Tests: other ways to run a command in the container. */
  execFor?: (box: EvalBox) => ExecFn;
  /** Tests: smaller limits for the checkout (the scripts read them from the environment). Production passes nothing. */
  walkLimits?: WalkLimits;
};

export type EvaluatorRunOutput = { verdict: Verdict; costUsd?: number; box: EvalBox };

/**
 * One isolated evaluator run (spec 6.3, 7.4): the models are compared FIRST, before any container exists; then the
 * evaluator gets its own container and its own checkout of `headSha`; the CLI runs there; the checkout is checked
 * from outside after the run; only then is the verdict read. Every failure is an EvaluateFailure with a class:
 * infra (same state again), config, or policy (BLOCKED). The slot and the box are removed by `destroySlot`; the caller then also calls `removeBoxFiles(out.box)` (the host dir of the file list must exist while the container can be started again).
 */
export async function runEvaluator(i: EvaluatorRunInput): Promise<EvaluatorRunOutput> {
  assertEvaluatorDiffers(i.evaluator, i.implementers);
  const fileList = await makeFileList(i.project, i.headSha);
  const argv = buildEvaluatorArgv({ kit: i.kit, model: i.evaluator.model, budgetUsd: i.budgetUsd, systemPrompt: i.systemPrompt });
  const out = await runIsolated({
    project: i.project, slot: i.slot, image: i.image, baseBranch: i.baseBranch, sha: i.headSha, fileList, brief: i.brief, apiKey: i.apiKey, timeoutMs: i.timeoutMs, stallMs: i.stallMs,
    ...(i.prepareArgv ? { prepareArgv: i.prepareArgv } : {}), ...(i.execFor ? { execFor: i.execFor } : {}), ...(i.walkLimits ? { walkLimits: i.walkLimits } : {}),
  }, {
    argv,
    files: { settings: renderSettings(i.kit), mcp: renderMcpConfig(i.kit, i.appOrigin), playwright: renderPlaywrightConfig(i.kit, i.appOrigin) },
    parse: (text, redact) => verdictOf(i, text, redact),
  });
  return { verdict: out.value, ...(out.costUsd === undefined ? {} : { costUsd: out.costUsd }), box: out.box };
}

/** The verdict of the model's text: validated, and its `agent` field (written by the model) replaced by the engine's own record. Production and the tests use this one function. */
export function verdictOf(i: Pick<EvaluatorRunInput, "task" | "headSha" | "evaluator">, text: string, redact: (t: string) => string): Verdict {
  return { ...readVerdict(text, i.task, i.headSha, redact), agent: { runtime: i.evaluator.runtime as Verdict["agent"]["runtime"], model: i.evaluator.model } }; // runtime is "claude" or "codex" here
}

/** `settle` for a verdict: the tests prove through it that the cost reaches a failure after the paid run. */
export async function settleRun(
  i: Pick<EvaluatorRunInput, "task" | "headSha" | "evaluator">, out: CliOutput, check: () => Promise<{ box: EvalBox }>, redact: (t: string) => string,
): Promise<EvaluatorRunOutput> {
  const r = await settle(out, check, () => verdictOf(i, out.verdictText, redact));
  return { verdict: r.value, ...(r.costUsd === undefined ? {} : { costUsd: r.costUsd }), box: r.box };
}
