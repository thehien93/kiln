import type { VerifyResult } from "../contract/index.ts";
import { openDossier } from "../dossier/index.ts";
import type { Run, Store, Task } from "../store/index.ts";
import { destroySlot, listSlots, openSlot } from "../workspace/index.ts";
import type { SlotInfo } from "../workspace/index.ts";
import { readAssignment, readCheckpointRecord } from "./assignment.ts";
import type { Assignment } from "./assignment.ts";
import { checkpointRun, pushHead, readCommit } from "./checkpoint.ts";
import type { CheckpointContext, CheckpointRequest, CheckpointResult } from "./checkpoint.ts";
import { buildCrashHandoff, diffStat, eventTail, journalTail, storeCrashHandoff } from "./crash-handoff.ts";
import { parseTrailers } from "./message.ts";
import type { RestoreAction } from "./restore.ts";
import { runGit } from "../git/index.ts";

export interface RecoverContext extends Omit<CheckpointContext, "runner" | "store"> {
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
}

export type RecoveryAction = "checkpointed" | "discarded" | "already-checkpointed" | "lost" | "unassigned" | "failed";

export interface RecoveryOutcome {
  taskId: string;
  runId: number;
  action: RecoveryAction;
  result?: CheckpointResult;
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
      outcomes.push(await ctx.store.withTaskLock(run.taskId, (_l, signal) => recoverOne(ctx, api, task, run, a, slot, signal)));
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
  const base = { taskId: run.taskId, runId: run.id, action: "unassigned" as const };
  try {
    await ctx.store.withTaskLock(run.taskId, () => {
      if (ctx.store.getRun(run.id)?.endedAt === null) ctx.store.finishRun(run.id, "crashed-unassigned");
    });
    return base;
  } catch (error) {
    return { ...base, action: "failed", error };
  }
}

async function recoverOne(
  ctx: RecoverContext, api: NonNullable<RecoverContext["slots"]>, task: Task, run: Run, a: Assignment, slot: SlotInfo | undefined, signal: AbortSignal,
): Promise<RecoveryOutcome> {
  const base = { taskId: task.id, runId: run.id };
  if (!RECOVERED_ROLES.includes(a.role)) {
    await finish(api, ctx, a, run, slot, "discarded");
    return { ...base, action: "discarded" };
  }
  const req: CheckpointRequest = {
    project: task.project, taskId: task.id, runId: a.runLabel, storeRunId: run.id, role: a.role, assignedSha: a.assignedSha, ref: a.ref,
    handoff: null, push: ctx.pushFor(task, a), lockHeld: { signal },
  };
  let result: CheckpointResult | undefined;
  let action: RecoveryAction = "checkpointed";
  if (slot) {
    const runner = ctx.runnerFor?.(a) ?? openSlot(a.projectId, a.slotId, { ...(ctx.slotBin ? { bin: ctx.slotBin } : {}) }).runner;
    result = await checkpointRun({ ...ctx, runner }, req);
  } else {
    result = await pushExisting(ctx, req, a);
    action = result === undefined ? "lost" : "already-checkpointed";
  }
  await handoff(ctx, task, run, a, result);
  await finish(api, ctx, a, run, slot, result === undefined ? "crashed-lost" : "crashed");
  return { ...base, action, ...(result ? { result } : {}) };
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
  const restores = (readCheckpointRecord(ctx.store, req.taskId, head)?.restores ?? []) as RestoreAction[];
  return { head, assignedSha: a.assignedSha, reused: true, steps: t.steps, restores, changed: [], push };
}

async function handoff(ctx: RecoverContext, task: Task, run: Run, a: Assignment, result: CheckpointResult | undefined): Promise<void> {
  const d = openDossier(ctx.home, task.project, task.id);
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
): Promise<void> {
  if (slot) await api.destroy(a.projectId, a.slotId, { ...(ctx.slotBin ? { bin: ctx.slotBin } : {}) });
  ctx.store.finishRun(run.id, outcome);
}
