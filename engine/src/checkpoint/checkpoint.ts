import type { Handoff } from "../contract/index.ts";
import { changedPaths, runGit } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { pushBranch, pushBranchHeld } from "../publish/index.ts";
import type { PushRequest, PushResult, PushStore } from "../publish/index.ts";
import type { Store } from "../store/index.ts";
import { TransferError, transferCommits } from "../transfer/index.ts";
import type { Runner, TransferLimits } from "../transfer/index.ts";
import { WorkspaceError, killContainerProcesses } from "../workspace/index.ts";
import { readCheckpointRecord, recordCheckpoint } from "./assignment.ts";
import { buildCheckpoint, removeStaleLocks, resolvePaths } from "./build.ts";
import type { BuildLimits, BuildPaths, Identity } from "./build.ts";
import { CheckpointError } from "./errors.ts";
import type { Omitted } from "./output-paths.ts";
import { WIP_CRASH_STEP, buildMessage, checkSteps, parseTrailers } from "./message.ts";
import type { RestoreAction } from "./restore.ts";

export const DEFAULT_IDENTITY: Readonly<Identity> = { name: "Kiln", email: "kiln@users.noreply.invalid" };

export type Stage = "killed" | "built" | "received";

export interface CheckpointContext {
  project: ProjectGit;
  store: PushStore & Pick<Store, "appendEvent" | "listEvents">;
  runner: Runner;
  /** Injected clock: author, committer and time of the commit come from here. */
  clock: () => Date;
  /** Private directory under the engine's home for bundle files. */
  tmpDir: string;
  /** Kills every process in the runner. Default: killContainerProcesses (needs a container handle). */
  kill?: () => Promise<void>;
  identity?: Identity;
  /** `workspace.writable_paths` of the project file at the base of the task: new files under them are never committed (#199). */
  outputPaths: readonly string[];
  /** Set by a caller that could not read the paths (the recovery): nothing is left out and the event says why. */
  outputPathsUnread?: string;
  paths?: Partial<BuildPaths>;
  buildLimits?: Partial<BuildLimits>;
  transferLimits?: Partial<TransferLimits>;
  /** Test hook, called after each stage; a test stops the process here. */
  onStage?: (stage: Stage) => void | Promise<void>;
}

export interface CheckpointRequest {
  /** Project key of the push state (the `project` of the store's push rows). */
  project: string;
  taskId: string;
  /** Run label (`r-0004`), also in the Kiln-Run trailer. */
  runId: string;
  /** Numeric id of the run in the store, for the events this call writes. */
  storeRunId?: number;
  role: string;
  assignedSha: string;
  /** `refs/heads/kiln/...` in engine.git. Also the ref the push updates. */
  ref: string;
  /** The validated handoff of the run; null for a WIP checkpoint after a crash (Kiln-Step: wip-crash). */
  handoff: Handoff | null;
  push: Omit<PushRequest, "project" | "engineGit" | "ref" | "head">;
  /** Set when the caller already holds the task lock (pass the lock's signal). Otherwise the push takes it. */
  lockHeld?: { signal?: AbortSignal };
  /**
   * Called with the checkpoint commit once it is in engine.git and BEFORE anything is pushed. A throw stops the call: the commit stays
   * at `ref` (the caller decides what to do with it) and nothing leaves the engine. Used by the `oops` run, whose diff is checked here.
   */
  beforePush?: (head: string) => Promise<void>;
}

export interface CheckpointResult {
  /** The checkpoint commit, now in engine.git at `ref`. */
  head: string;
  assignedSha: string;
  /** True when the commit was already in engine.git (a repeat after a crash): nothing was built. */
  reused: boolean;
  steps: string[];
  /** H8a: instruction files put back (or removed). Empty for a reused commit whose record was lost. */
  restores: RestoreAction[];
  changed: string[];
  /** New files under the output paths that were left out (count and a bounded, cleaned list); also in the `run.checkpoint` event. */
  omitted: Omitted;
  /** Not swallowed: `foreign`, `missing` and `lease_failed` need a person. */
  push: PushResult;
}

const ROLES = ["plan", "implement"];

async function killAll(ctx: CheckpointContext): Promise<void> {
  if (ctx.kill) return await ctx.kill();
  if ("exec" in ctx.runner) throw new TypeError("a runner without a container needs ctx.kill");
  try {
    await killContainerProcesses(ctx.runner);
  } catch (e) {
    if (e instanceof WorkspaceError) throw new TransferError("DOCKER_FAILED", `${e.code}: ${e.message.slice(0, 300)}`);
    throw e;
  }
}

async function readRef(gitDir: string, ref: string): Promise<string | null> {
  const r = await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { gitDir, okExitCodes: [1] });
  return r.exitCode === 0 ? r.stdout.toString("utf8").trim() : null;
}

/** Parents and message of a commit in engine.git (read with cat-file: no diff, no attributes, no config). */
export async function readCommit(gitDir: string, sha: string): Promise<{ parents: string[]; message: string }> {
  const raw = (await runGit(["cat-file", "commit", sha], { gitDir })).stdout.toString("utf8");
  const cut = raw.indexOf("\n\n");
  const head = cut < 0 ? raw : raw.slice(0, cut);
  const parents = head.split("\n").filter((l) => l.startsWith("parent ")).map((l) => l.slice(7));
  return { parents, message: cut < 0 ? "" : raw.slice(cut + 2) };
}

function checkRequest(req: CheckpointRequest): string[] {
  if (!ROLES.includes(req.role)) throw new CheckpointError("UNSUPPORTED_ROLE", `a ${req.role} run is never checkpointed by this routine (spec 5.5, 7.4 rule 1)`);
  const h = req.handoff;
  if (h === null) return [WIP_CRASH_STEP];
  if (h.task_id !== req.taskId || h.run_id !== req.runId) throw new CheckpointError("BAD_REQUEST", "the handoff belongs to another task or run");
  return checkSteps(h.completed_steps);
}

/**
 * The checkpoint of one plan or implement run (H7, H8, H8a, spec 5.5): kill every process in the runner, remove
 * stale lock files, build ONE commit on the assigned parent in a fresh git directory, move it to engine.git by
 * bundle, and push it under the task lock. Whatever commits the agent made are not kept.
 *
 * Safe to run again after any crash: the decision comes from what `ref` holds in engine.git. Absent or at the
 * assigned SHA: build and receive. A checkpoint of this run on the assigned SHA: skip to the push, which the
 * push routine reconciles. Anything else: BRANCH_MOVED, nothing is changed.
 */
export async function checkpointRun(ctx: CheckpointContext, req: CheckpointRequest): Promise<CheckpointResult> {
  const steps = checkRequest(req);
  const message = buildMessage({ taskId: req.taskId, runId: req.runId, steps });
  const paths = resolvePaths(ctx.paths);
  const gitDir = ctx.project.engineGit;

  await killAll(ctx);
  await removeStaleLocks(ctx.runner, `${paths.workDir}/.git`, ctx.buildLimits?.timeoutMs ?? 120_000);
  await ctx.onStage?.("killed");

  const tip = await readRef(gitDir, req.ref);
  let head: string;
  let reused = false;
  let restores: RestoreAction[] = [];
  let omitted: Omitted = { count: 0, paths: [] };
  if (tip !== null && tip !== req.assignedSha) {
    const c = await readCommit(gitDir, tip);
    const t = parseTrailers(c.message);
    if (c.parents.length !== 1 || c.parents[0] !== req.assignedSha || t === undefined || t.run !== req.runId || t.task !== req.taskId) {
      throw new CheckpointError("BRANCH_MOVED", `${req.ref} holds ${tip}, which is neither the assigned SHA nor a checkpoint of ${req.runId}`);
    }
    head = tip;
    reused = true;
    const record = readCheckpointRecord(ctx.store, req.taskId, tip);
    restores = (record?.restores ?? []) as RestoreAction[];
    omitted = record?.omitted ?? omitted;
  } else {
    const built = await buildCheckpoint(ctx.runner, {
      assignedSha: req.assignedSha, ref: req.ref, message, identity: ctx.identity ?? DEFAULT_IDENTITY,
      when: Math.floor(ctx.clock().getTime() / 1000), outputPaths: ctx.outputPaths, paths: ctx.paths, limits: ctx.buildLimits,
    });
    await ctx.onStage?.("built");
    const got = await transferCommits(ctx.project, ctx.runner, {
      ref: req.ref, assignedSha: req.assignedSha, destRef: req.ref, expectedOldSha: tip, tmpDir: ctx.tmpDir,
      workDir: paths.scratchDir, ...(ctx.transferLimits ? { limits: ctx.transferLimits } : {}),
    });
    const only = got.commits[0];
    if (got.commits.length !== 1 || only === undefined || only.sha !== built.commit || only.parents.length !== 1 || only.parents[0] !== req.assignedSha) {
      throw new CheckpointError("NOT_ONE_COMMIT", "the bundle did not hold exactly the checkpoint commit on the assigned SHA");
    }
    head = got.newSha;
    restores = built.restores;
    omitted = ctx.outputPathsUnread === undefined ? built.omitted : { ...built.omitted, unread: ctx.outputPathsUnread };
    recordCheckpoint(ctx.store, req.taskId, req.storeRunId, { commit: head, restores, omitted });
    await ctx.onStage?.("received");
  }

  const changed = await changedPaths(gitDir, req.assignedSha, head);
  await req.beforePush?.(head);
  const push = await pushHead(ctx, req, head);
  return { head, assignedSha: req.assignedSha, reused, steps, restores, changed, omitted, push };
}

/** Push `head` of `req.ref` with the shared routine, under the task lock (taken here unless the caller holds it). */
export async function pushHead(ctx: Pick<CheckpointContext, "project" | "store">, req: CheckpointRequest, head: string): Promise<PushResult> {
  const pushReq: PushRequest = { ...req.push, project: req.project, engineGit: ctx.project.engineGit, ref: req.ref, head };
  return req.lockHeld
    ? await pushBranchHeld(ctx.store, req.lockHeld.signal, pushReq)
    : await pushBranch(ctx.store, req.taskId, pushReq);
}
