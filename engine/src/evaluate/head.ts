import type { Task, Verdict } from "../contract/index.ts";
import { buildEvalBrief } from "../context/eval-brief.ts";
import type { EvalBriefInput } from "../context/eval-brief.ts";
import type { ProjectGit } from "../git/index.ts";
import type { Slot } from "../workspace/index.ts";
import { startEvalApp } from "./app.ts";
import type { AppFailure, AppPlan } from "./app.ts";
import type { EvaluatorKit } from "./config.ts";
import { removeBoxFiles } from "./container.ts";
import { makeEvalDiff } from "./diff.ts";
import { FILE_LIST_PATH, briefRefused } from "./filelist.ts";
import { runEvaluator } from "./evaluator.ts";
import type { EvaluatorRunInput } from "./evaluator.ts";
import { assertEvaluatorDiffers } from "./models.ts";
import type { AgentIdentity } from "./models.ts";

/** What the brief builder needs from the loop besides the diff, the file list, the task and the two SHAs, which `evaluateHead` supplies. */
export type EvaluateHeadBrief = Omit<EvalBriefInput, "baseSha" | "headSha" | "task" | "diff" | "fileList">;

export type EvaluateHeadInput = {
  project: ProjectGit;
  /** The slot of the task. Its runner is stopped for the grading container (spec 7.4); the caller starts it again if it needs it. */
  slot: Slot;
  /** The eval image, from `ensureEvalImage`. */
  image: string;
  /** The task branch's base: engine.git has `baseSha`; the mirror is published from this branch when it lacks the head. */
  baseBranch: string;
  baseSha: string;
  headSha: string;
  task: Task;
  /** The evaluator's own (runtime, model), from the engine's configuration. */
  evaluator: AgentIdentity;
  /**
   * The (runtime, model) of EVERY implement run of this task, from the engine's own records of the runs it started, never from a
   * handoff or a verdict. An empty list is refused.
   */
  implementers: readonly AgentIdentity[];
  kit: EvaluatorKit;
  /** From the project config at base: how to install, generate, start and check the app. */
  app: AppPlan;
  brief: EvaluateHeadBrief;
  /** Text appended to the system prompt: the project's instruction files as of BASE. */
  systemPrompt: string;
  /** Key for apiKeyHelper: one file in the HOME tmpfs of the eval container, nowhere else. */
  apiKey: string;
  budgetUsd: number;
  timeoutMs: number;
  stallMs: number;
  /** Tests only (a fake CLI, smaller checkout limits). Production passes nothing. */
  forTests?: Pick<EvaluatorRunInput, "prepareArgv" | "execFor" | "walkLimits">;
};

export type EvaluateHeadResult =
  /** A validated verdict. The only result that moves the task forward. */
  | { kind: "verdict"; verdict: Verdict; costUsd?: number; healthchecks: number; cleanupFailed: boolean }
  /** The app did not start. No evaluator ran and nothing was paid. The caller classifies it (spec 4.4 "Setup fail"). */
  | { kind: "app_failed"; failure: AppFailure };

/**
 * Evaluate one head (spec 6.3, 7.4): the models are compared first, the diff and the brief are built and proven whole, the
 * app is started from a clean checkout of the exact SHA in a disposable grading container, and one isolated evaluator run
 * judges it. Every policy refusal comes before any container exists and before anything is paid; every container is
 * removed before this returns, whatever happened. Failures that are not a verdict and not a failed app are an
 * `EvaluateFailure` with a class (infra, config, policy).
 *
 * Not wired into the loop: that is the work of #27.
 */
export async function evaluateHead(i: EvaluateHeadInput): Promise<EvaluateHeadResult> {
  assertEvaluatorDiffers(i.evaluator, i.implementers);
  const diff = await makeEvalDiff(i.project, i.baseSha, i.headSha);
  const brief = buildEvalBrief({ ...i.brief, baseSha: i.baseSha, headSha: i.headSha, task: i.task, diff, fileList: FILE_LIST_PATH });
  if (!brief.ok) throw briefRefused(brief.error);
  const started = await startEvalApp({ ...i.app, slot: i.slot, project: i.project, sha: i.headSha });
  if (!started.ok) return { kind: "app_failed", failure: started.failure };
  const { app } = started;
  let stopped: Promise<boolean> | undefined;
  const stop = (): Promise<boolean> => (stopped ??= app.stop());
  try {
    const out = await runEvaluator({
      project: i.project, slot: i.slot, image: i.image, task: i.task, baseBranch: i.baseBranch, headSha: i.headSha, evaluator: i.evaluator,
      implementers: i.implementers, kit: i.kit, appOrigin: app.origin, brief: brief.text, systemPrompt: i.systemPrompt, apiKey: i.apiKey,
      budgetUsd: i.budgetUsd, timeoutMs: i.timeoutMs, stallMs: i.stallMs, ...i.forTests,
    });
    await removeBoxFiles(out.box);
    const cleanupFailed = !(await stop());
    return { kind: "verdict", verdict: out.verdict, ...(out.costUsd === undefined ? {} : { costUsd: out.costUsd }), healthchecks: app.healthchecks, cleanupFailed };
  } finally {
    await stop();
  }
}
