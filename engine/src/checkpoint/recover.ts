import type { VerifyResult } from "../contract/index.ts";
import { openDossier } from "../dossier/index.ts";
import { StoreError } from "../store/index.ts";
import type { Run, Store, Task, TaskLock } from "../store/index.ts";
import { destroySlot, listSlots, openSlot } from "../workspace/index.ts";
import type { SlotInfo } from "../workspace/index.ts";
import { readAssignment, readCheckpointRecord } from "./assignment.ts";
import type { Assignment } from "./assignment.ts";
import { checkpointRun, pushHead, readCommit } from "./checkpoint.ts";
import type { CheckpointContext, CheckpointRequest, CheckpointResult } from "./checkpoint.ts";
import { compareStoredExpectation } from "./dossier-expected.ts";
import { buildCrashHandoff, diffStat, eventTail, journalTail, storeCrashHandoff } from "./crash-handoff.ts";
import { parseTrailers } from "./message.ts";
import { outputPathsAt } from "./output-paths.ts";
import type { RestoreAction } from "./restore.ts";
import { runGit } from "../git/index.ts";

/** The output paths come from the project file at the base of each recovered run (`outputPathsAt`), never from the caller. */
export interface RecoverContext extends Omit<CheckpointContext, "runner" | "store" | "outputPaths" | "outputPathsUnread"> {
  store: Store;
  /** `$KILN_HOME`: the dossiers are under it. */
  home: string;
  /** Narrows the search for leftover slots by label (tests pass `{ "kiln.test": id }`). */
  slotLabels?: Readonly<Record<string, string>>;
  slotBin?: string;
  /** Remote, base branch tip, scanner and auth for the push of this task. */
  pushFor: (task: Task, a: Assignment) => CheckpointRequest["push"];
  verifyFor?: (task: Task) => VerifyResult | null;
  /** Masks the model key in the crash handoff. Required: a caller that forgets it would store the key. */
  redact: (text: string) => string;
  reason?: string;
  /** Test seams; default to the real docker-backed functions. */
  runnerFor?: (a: Assignment) => CheckpointContext["runner"];
  slots?: { list: typeof listSlots; destroy: typeof destroySlot };
  /**
   * The one task the caller works on itself (it holds `run:<task>`, or the lease of the task, and says so by name). Its runs are recovered
   * without the checks below. Every other task is touched only when nobody works on it: see `whenIdle`. Absent: no task is the caller's own.
   */
  self?: { taskId: string };
}

export type RecoveryAction = "checkpointed" | "discarded" | "already-checkpointed" | "lost" | "unassigned" | "skipped" | "failed";

export interface RecoveryOutcome {
  taskId: string;
  runId: number;
  action: RecoveryAction;
  result?: CheckpointResult;
  /** Set for "skipped": somebody works on the task (`run-locked`, `leased`). The run is left as it is for a later pass. */
  why?: "run-locked" | "leased";
  /** Set for "failed": the error, kept for the caller (policy or infrastructure, see isPolicyError). */
  error?: unknown;
}

export interface RecoveryReport {
  outcomes: RecoveryOutcome[];
  /** Leftover slots that no open run claims. They are not touched. */
  orphanSlots: SlotInfo[];
}

const RECOVERED_ROLES = ["plan", "implement"];

function slotOf(slots: readonly SlotInfo[], a: Assignment): SlotInfo | undefined {
  return slots.find((s) => s.projectId === a.projectId && s.slotId === a.slotId);
}

/**
 * Recovery at engine start (spec 5.5, 7.4 rule 1). For every run the store still has open: kill the runner, fold
 * and checkpoint with `Kiln-Step: wip-crash` (also for a clean tree), receive, push, store a crash handoff, destroy
 * the slot, close the run. Rebase and evaluate runs get no commit: the slot is dropped. Every step looks at what
 * already happened (the branch in engine.git, the dossier, the slot) so a second crash anywhere only repeats work.
 */
export async function recoverCrashedRuns(ctx: RecoverContext): Promise<RecoveryReport> {
  const api = ctx.slots ?? { list: listSlots, destroy: destroySlot };
  const slots = await api.list({ ...(ctx.slotBin ? { bin: ctx.slotBin } : {}), ...(ctx.slotLabels ? { labels: ctx.slotLabels } : {}) });
  const outcomes: RecoveryOutcome[] = [];
  const claimed = new Set<SlotInfo>();
  for (const run of ctx.store.listOpenRuns()) {
    const task = ctx.store.getTask(run.taskId);
    const a = task === undefined ? undefined : readAssignment(ctx.store, run.taskId, run.id);
    if (task === undefined || a === undefined) {
      outcomes.push(await closeUnassigned(ctx, run));
      continue;
    }
    const slot = slotOf(slots, a);
    if (slot) claimed.add(slot);
    try {
      outcomes.push(await ctx.store.withTaskLock(run.taskId, (_l, signal) => idleOr(ctx, run, () => recoverOne(ctx, api, task, run, a, slot, signal))));
    } catch (error) {
      outcomes.push({ taskId: run.taskId, runId: run.id, action: "failed", error });
    }
  }
  return { outcomes, orphanSlots: slots.filter((s) => !claimed.has(s)) };
}

/**
 * A run with no assignment record never had a workspace of its own to save: a plan run, an evaluation and a contract review have none by
 * design, and an implement run that died between its reservation and its assignment had not started. Nothing can reach engine.git from
 * it, so the row is closed (once, under the task lock) and its reservation counts in full as its cost, as for any run that reported none.
 * Left open it would count for ever and the reconciler would take the task as running. Existing rows are repaired by the same pass.
 */
async function closeUnassigned(ctx: RecoverContext, run: Run): Promise<RecoveryOutcome> {
  const base: RecoveryOutcome = { taskId: run.taskId, runId: run.id, action: "unassigned" };
  try {
    return await ctx.store.withTaskLock(run.taskId, () => idleOr(ctx, run, () => (closeIfIdle(ctx, run, "crashed-unassigned") ? base : leasedOutcome(run))));
  } catch (error) {
    return { ...base, action: "failed", error };
  }
}

const own = (ctx: RecoverContext, taskId: string): boolean => ctx.self?.taskId === taskId;

/** A live lease of a worker: nobody else may close its runs. The store's own clock reads it, as the dispatcher does. */
function leasedNow(ctx: RecoverContext, taskId: string): boolean {
  const t = ctx.store.getTask(taskId);
  return t !== undefined && t.leaseOwner !== null && t.leaseUntil !== null && t.leaseUntil >= ctx.clock().toISOString();
}

/**
 * THE rule of this module: a run is touched only when nobody works on its task. The task is somebody's when `kiln run` holds `run:<task>`
 * (a lock a dead holder loses: its pid is gone or its lease ran out) or a worker holds a live lease. The check and the work happen under
 * the lock `run:<task>`, taken here and kept until the work is done, so a `kiln run` cannot start in between; the end of the work
 * (`closeIfIdle`) looks at the lease once more inside its own transaction, because a claim does not take that lock. The caller's own
 * task (`ctx.self`) is exempt: the caller holds its right to write, and says so by name. A skipped run is left as it is, and
 * a later pass recovers it. Assigned runs are guarded by the same rule: before this, only the lock `<task>` stood between the recovery and a live run.
 */
async function idleOr(ctx: RecoverContext, run: Run, work: () => Promise<RecoveryOutcome> | RecoveryOutcome): Promise<RecoveryOutcome> {
  const skipped = (why: "run-locked" | "leased"): RecoveryOutcome => ({ taskId: run.taskId, runId: run.id, action: "skipped", why });
  if (own(ctx, run.taskId)) return await work();
  let lock: TaskLock;
  try {
    lock = ctx.store.acquireTaskLock(`run:${run.taskId}`);
  } catch (e) {
    if (e instanceof StoreError && e.code === "LOCK_HELD") return skipped("run-locked");
    throw e;
  }
  try {
    return leasedNow(ctx, run.taskId) ? skipped("leased") : await work();
  } finally {
    ctx.store.releaseTaskLock(lock);
  }
}

const leasedOutcome = (run: Run): RecoveryOutcome => ({ taskId: run.taskId, runId: run.id, action: "skipped", why: "leased" });

/** Close the run (once) unless a worker took the task since the look: the lease is read in the transaction of the write. False: left open. */
function closeIfIdle(ctx: RecoverContext, run: Run, outcome: string): boolean {
  return ctx.store.transaction(() => {
    if (!own(ctx, run.taskId) && leasedNow(ctx, run.taskId)) return false;
    if (ctx.store.getRun(run.id)?.endedAt === null) ctx.store.finishRun(run.id, outcome);
    return true;
  });
}

async function recoverOne(
  ctx: RecoverContext, api: NonNullable<RecoverContext["slots"]>, task: Task, run: Run, a: Assignment, slot: SlotInfo | undefined, signal: AbortSignal,
): Promise<RecoveryOutcome> {
  const base = { taskId: task.id, runId: run.id };
  if (!RECOVERED_ROLES.includes(a.role)) {
    return (await finish(api, ctx, a, run, slot, "discarded")) ? { ...base, action: "discarded" } : leasedOutcome(run);
  }
  const req: CheckpointRequest = {
    project: task.project, taskId: task.id, runId: a.runLabel, storeRunId: run.id, role: a.role, assignedSha: a.assignedSha, ref: a.ref,
    handoff: null, push: ctx.pushFor(task, a), lockHeld: { signal },
  };
  let result: CheckpointResult | undefined;
  let action: RecoveryAction = "checkpointed";
  if (slot) {
    const runner = ctx.runnerFor?.(a) ?? openSlot(a.projectId, a.slotId, { ...(ctx.slotBin ? { bin: ctx.slotBin } : {}) }).runner;
    const out = await outputPathsOfRun(ctx, req.push.base, a);
    result = await checkpointRun({ ...ctx, runner, outputPaths: out.paths, ...(out.unread === undefined ? {} : { outputPathsUnread: out.unread }) }, req);
  } else {
    result = await pushExisting(ctx, req, a);
    action = result === undefined ? "lost" : "already-checkpointed";
  }
  await handoff(ctx, task, run, a, result);
  const closed = await finish(api, ctx, a, run, slot, result === undefined ? "crashed-lost" : "crashed");
  return closed ? { ...base, action, ...(result ? { result } : {}) } : leasedOutcome(run);
}

/**
 * The output paths of a run come from the project file at the BASE of its task, never at `assignedSha` (a checkpoint of the agent from run 2 on).
 * The base is the one recorded with the assignment; for an older assignment it is the merge base of `assignedSha` with the base branch tip.
 * No base found: nothing is left out, and the event says why.
 */
async function outputPathsOfRun(ctx: RecoverContext, baseTip: string, a: Assignment): Promise<{ paths: string[]; unread?: string }> {
  const gitDir = ctx.project.engineGit;
  if (a.baseSha !== undefined) return await outputPathsAt(gitDir, a.baseSha);
  const r = await runGit(["merge-base", a.assignedSha, baseTip], { gitDir, okExitCodes: [1] });
  const sha = r.stdout.toString("utf8").trim();
  if (r.exitCode !== 0 || !/^[0-9a-f]{40}$/.test(sha)) return { paths: [], unread: "the base of the task is not known (no merge base with the base branch)" };
  return await outputPathsAt(gitDir, sha);
}

/** The slot is gone: if engine.git already holds this run's checkpoint on the branch, push it again (the push reconciles). */
async function pushExisting(ctx: RecoverContext, req: CheckpointRequest, a: Assignment): Promise<CheckpointResult | undefined> {
  const gitDir = ctx.project.engineGit;
  const r = await runGit(["rev-parse", "--verify", "--quiet", `${a.ref}^{commit}`], { gitDir, okExitCodes: [1] });
  if (r.exitCode !== 0) return undefined;
  const head = r.stdout.toString("utf8").trim();
  if (head === a.assignedSha) return undefined;
  const c = await readCommit(gitDir, head);
  const t = parseTrailers(c.message);
  if (c.parents.length !== 1 || c.parents[0] !== a.assignedSha || t === undefined || t.run !== a.runLabel) return undefined;
  const push = await pushHead(ctx, req, head);
  const record = readCheckpointRecord(ctx.store, req.taskId, head);
  const restores = (record?.restores ?? []) as RestoreAction[];
  return { head, assignedSha: a.assignedSha, reused: true, steps: t.steps, restores, changed: [], omitted: record?.omitted ?? { count: 0, paths: [] }, push };
}

async function handoff(ctx: RecoverContext, task: Task, run: Run, a: Assignment, result: CheckpointResult | undefined): Promise<void> {
  const d = openDossier(ctx.home, task.project, task.id);
  await compareStoredExpectation(ctx.store, d, ctx.redact); // before the first write of the engine into this dossier
  const stat = result ? await diffStat(ctx.project.engineGit, a.assignedSha, result.head) : "";
  const facts = {
    taskId: task.id, assignment: a,
    reason: result ? (ctx.reason ?? "the engine restarted while the run was active") : "the engine restarted and the workspace was already gone",
    diffStat: stat, changed: result?.changed ?? [], journal: journalTail(d), verify: ctx.verifyFor?.(task) ?? null,
    eventTail: eventTail(ctx.store, task.id, run.id), restores: result?.restores ?? [], redact: ctx.redact,
  };
  storeCrashHandoff(ctx.store, d, buildCrashHandoff(facts), run.id);
}

async function finish(
  api: NonNullable<RecoverContext["slots"]>, ctx: RecoverContext, a: Assignment, run: Run, slot: SlotInfo | undefined, outcome: string,
): Promise<boolean> {
  // Look BEFORE the slot is destroyed: a worker that took the task since the first look may already use this slot id. What stays is
  // the span of the docker call itself, which no lock can cover (a claim takes no lock); the engine start recovers before workers run.
  if (slot && !own(ctx, run.taskId) && leasedNow(ctx, run.taskId)) return false;
  if (slot) await api.destroy(a.projectId, a.slotId, { ...(ctx.slotBin ? { bin: ctx.slotBin } : {}) });
  return closeIfIdle(ctx, run, outcome);
}
