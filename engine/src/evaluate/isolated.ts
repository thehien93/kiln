import type { ExecFn } from "../adapters/agent/index.ts";
import { makeRedactor } from "../git/env.ts";
import type { ProjectGit } from "../git/index.ts";
import type { Slot } from "../workspace/index.ts";
import { checkEvalCheckout } from "./check.ts";
import { EVAL_CHECKOUT } from "./config.ts";
import type { WalkLimits } from "./container.ts";
import { cloneEvalCheckout, containerExec, evalCliEnv, installKit, removeBoxFiles, startEvalBox } from "./container.ts";
import type { EvalBox } from "./container.ts";
import { withCleanup, withCost } from "./errors.ts";
import { runEvaluatorCli } from "./run-cli.ts";
import type { CliOutput } from "./run-cli.ts";

/** What every isolated model run needs: the box, its own read-only checkout of `sha`, the key helper, the CLI under limits. */
export type IsolatedInput = {
  project: ProjectGit;
  slot: Slot;
  image: string;
  /** Branch the mirror is published from when it lacks `sha`. */
  baseBranch: string;
  /** The commit the box checks out (the head for an evaluation, the base for a contract review). */
  sha: string;
  /** Names of the files of `sha`, mounted outside the checkout; absent: no file list. */
  fileList?: string;
  /** The brief (stdin). */
  brief: string;
  apiKey: string;
  timeoutMs: number;
  stallMs: number;
  prepareArgv?: (argv: string[]) => string[];
  execFor?: (box: EvalBox) => ExecFn;
  walkLimits?: WalkLimits;
};

/** What differs between runs: the CLI arguments, the config files, and how the text of the answer becomes a value. */
export type IsolatedHow<T> = {
  argv: string[];
  files: { settings: string; mcp: string; playwright: string };
  /** Throws an EvaluateFailure for an answer it does not accept. */
  parse: (text: string, redact: (t: string) => string) => T;
};

export type IsolatedOutput<T> = { value: T; costUsd?: number; box: EvalBox };

/**
 * After the paid run: the checkout is checked from outside, then the answer is read. Whatever fails here fails AFTER the money
 * was spent, so the failure carries the cost the CLI reported. `check` resolves to what the result adds (the box).
 */
export async function settle<T>(out: CliOutput, check: () => Promise<{ box: EvalBox }>, parse: () => T): Promise<IsolatedOutput<T>> {
  try {
    const { box } = await check();
    const value = parse();
    return { value, ...(out.costUsd === undefined ? {} : { costUsd: out.costUsd }), box };
  } catch (e) {
    throw withCost(e, out.costUsd);
  }
}

/**
 * One isolated run (spec 7.4 container eval): its own container and volume, its own checkout of `sha`, the CLI runs there,
 * the checkout is checked from outside, only then is the answer read. On a failure the host files of the box are removed here;
 * the container and volume are removed by the caller (`removeEvalBox`, in `teardown`) on every path.
 */
export async function runIsolated<T>(i: IsolatedInput, how: IsolatedHow<T>): Promise<IsolatedOutput<T>> {
  const box = await startEvalBox(i.slot, { image: i.image, mirrorPath: i.project.mirrorGit, ...(i.fileList === undefined ? {} : { fileList: i.fileList }) });
  try {
    await cloneEvalCheckout(i.project, box, i.sha, i.baseBranch, i.walkLimits);
    await installKit(box.container, { ...how.files, key: i.apiKey });
    const redact = makeRedactor({ ANTHROPIC_API_KEY: i.apiKey });
    const out = await runEvaluatorCli(i.execFor?.(box) ?? containerExec(box.container), {
      argv: i.prepareArgv?.(how.argv) ?? how.argv, env: evalCliEnv(), redact, stdin: i.brief, cwd: EVAL_CHECKOUT, timeoutMs: i.timeoutMs, stallMs: i.stallMs,
    });
    const walk = i.walkLimits === undefined ? {} : { walkLimits: i.walkLimits };
    return await settle(out, () => checkEvalCheckout(i.project, box, { sha: i.sha, image: i.image, ...walk }).then(() => ({ box })), () => how.parse(out.verdictText, redact));
  } catch (e) {
    // The box is lost with the error; on success it stays: a later start of the container needs the mount.
    const filesGone = await removeBoxFiles(box).then(() => true, () => false);
    throw withCleanup(e, !filesGone);
  }
}
