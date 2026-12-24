import type { Task, Verdict } from "../contract/index.ts";
import type { ProjectGit } from "../git/index.ts";
import type { Slot } from "../workspace/index.ts";
import { checkEvalCheckout } from "./check.ts";
import { buildEvaluatorArgv, renderMcpConfig, renderPlaywrightConfig, renderSettings, EVAL_CHECKOUT } from "./config.ts";
import type { EvaluatorKit } from "./config.ts";
import type { WalkLimits } from "./container.ts";
import { cloneEvalCheckout, containerExec, installKit, removeBoxFiles, startEvalBox } from "./container.ts";
import type { EvalBox } from "./container.ts";
import { evalCliEnv } from "./container.ts";
import { makeRedactor } from "../git/env.ts";
import { withCleanup, withCost } from "./errors.ts";
import { makeFileList } from "./filelist.ts";
import { assertEvaluatorDiffers } from "./models.ts";
import type { AgentIdentity } from "./models.ts";
import { readVerdict, runEvaluatorCli } from "./run-cli.ts";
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
  const box = await startEvalBox(i.slot, { image: i.image, mirrorPath: i.project.mirrorGit, fileList });
  try {
    return await runInBox(i, box);
  } catch (e) {
    // The box is lost with the error; on success it stays: a later start of the container needs the mount.
    const filesGone = await removeBoxFiles(box).then(() => true, () => false);
    throw withCleanup(e, !filesGone);
  }
}

async function runInBox(i: EvaluatorRunInput, box: EvalBox): Promise<EvaluatorRunOutput> {
  await cloneEvalCheckout(i.project, box, i.headSha, i.baseBranch, i.walkLimits);
  await installKit(box.container, {
    settings: renderSettings(i.kit), mcp: renderMcpConfig(i.kit, i.appOrigin), playwright: renderPlaywrightConfig(i.kit, i.appOrigin), key: i.apiKey,
  });
  const argv = buildEvaluatorArgv({ kit: i.kit, model: i.evaluator.model, budgetUsd: i.budgetUsd, systemPrompt: i.systemPrompt });
  const exec = i.execFor?.(box) ?? containerExec(box.container);
  const redact = makeRedactor({ ANTHROPIC_API_KEY: i.apiKey });
  const out = await runEvaluatorCli(exec, {
    argv: i.prepareArgv?.(argv) ?? argv, env: evalCliEnv(), redact, stdin: i.brief, cwd: EVAL_CHECKOUT, timeoutMs: i.timeoutMs, stallMs: i.stallMs,
  });
  return await settleRun(i, out, () => checkEvalCheckout(i.project, box, { sha: i.headSha, image: i.image, ...(i.walkLimits === undefined ? {} : { walkLimits: i.walkLimits }) }).then(() => ({ box })), redact);
}

/**
 * After the paid run: the checkout is checked from outside, then the verdict is read. Whatever fails here fails AFTER the
 * money was spent, so the failure carries the cost the CLI reported. `check` resolves to what the result adds (the box).
 */
export async function settleRun(
  i: Pick<EvaluatorRunInput, "task" | "headSha" | "evaluator">, out: CliOutput, check: () => Promise<{ box: EvalBox }>, redact: (t: string) => string,
): Promise<EvaluatorRunOutput> {
  try {
    const { box } = await check();
    // The `agent` field of the verdict was written by the model; the engine's own record replaces it.
    const verdict = { ...readVerdict(out.verdictText, i.task, i.headSha, redact), agent: { runtime: i.evaluator.runtime as Verdict["agent"]["runtime"], model: i.evaluator.model } }; // runtime is "claude" or "codex" here
    return { verdict, ...(out.costUsd === undefined ? {} : { costUsd: out.costUsd }), box };
  } catch (e) {
    throw withCost(e, out.costUsd); // the paid run happened: the failure carries its cost
  }
}
