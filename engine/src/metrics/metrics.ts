import type { ParsedEvent } from "./events.ts";
import type { MetricInput, TaskRow } from "./input.ts";
import { PROJECT_KINDS } from "../store/index.ts";
import { asBlock } from "./blocks.ts";
import { inWindow } from "./window.ts";
import type { Window } from "./window.ts";

export type MetricName =
  | "autonomous_completion_rate" | "human_interventions_per_task" | "first_pass_verify_rate" | "evaluator_catch_rate"
  | "revert_rate" | "cost_per_merged_task" | "time_per_merged_task" | "blocked_by_spec_rate";

export type Unit = "ratio" | "count" | "usd" | "ms";
export type Metric =
  | { name: MetricName; status: "value"; value: number; numerator: number; denominator: number; unit: Unit; note: string; lowerBound?: { unpricedRuns: number; runs: number } }
  /** A count with no rate: the acts are there and the cohort that would divide them is empty. */
  | { name: MetricName; status: "count_only"; value: number; unit: "count"; note: string }
  | { name: MetricName; status: "no_data"; note: string }
  | { name: MetricName; status: "no_source"; note: string };

type Of<T extends ParsedEvent["type"]> = Extract<ParsedEvent, { type: T }>;

function ofType<T extends ParsedEvent["type"]>(input: MetricInput, type: T): Of<T>[] {
  return input.events.filter((e): e is Of<T> => e.type === type);
}

function firstPerTask<E extends ParsedEvent>(events: E[]): Map<string, E> {
  const out = new Map<string, E>();
  for (const e of events) if (!out.has(e.taskId)) out.set(e.taskId, e);
  return out;
}

function ratio(name: MetricName, num: number, den: number, note: string, noData: string): Metric {
  return den === 0 ? { name, status: "no_data", note: noData } : { name, status: "value", value: num / den, numerator: num, denominator: den, unit: "ratio", note };
}

/** The tasks whose (first) `task.merged` event falls in the window: the cohort of four metrics. */
function mergedIn(input: MetricInput, w: Window): Of<"task.merged">[] {
  return [...firstPerTask(ofType(input, "task.merged")).values()].filter((e) => inWindow(e.at, w));
}

/** The task of a ticket is all its versions (`id`, `id@v2`, ...): a person's act on any of them is an act on the task. */
const baseOf = (id: string): string => id.replace(/@v\d+$/, "");

/** A task that reached its end: merged (its first merge), or cancelled with no version left alive. `endSeq` bounds the interventions that came before the merge. */
type Ended = { base: string; how: "merged" | "cancelled"; at: Date; seq: number; by: "engine" | "human" | undefined };

/**
 * Spec 9 counts per task, not per merged task: a task that was cancelled, or abandoned, or replaced by a new version after a person
 * edited the ticket, is a task a person had to touch, and leaving it out would show a better rate than the work had. The cohort of the
 * two intervention metrics is every task that ENDED in the window: merged (its first `task.merged`) or cancelled (its last
 * `task.transition` to CANCELLED, when every known version is cancelled).
 */
function endedIn(input: MetricInput, w: Window): Ended[] {
  const out = new Map<string, Ended>();
  for (const e of input.events) {
    if (e.type === "task.merged" && !out.has(baseOf(e.taskId))) out.set(baseOf(e.taskId), { base: baseOf(e.taskId), how: "merged", at: e.at, seq: e.seq, by: e.by });
  }
  const alive = new Set(input.tasks.filter((t) => t.status !== "CANCELLED").map((t) => baseOf(t.id)));
  const cancelled = new Map<string, Ended>();
  for (const e of input.events) {
    if (e.type === "task.transition" && e.to === "CANCELLED") cancelled.set(baseOf(e.taskId), { base: baseOf(e.taskId), how: "cancelled", at: e.at, seq: e.seq, by: undefined });
  }
  // A ticket cancelled before its first claim is no task the engine took: leaving it out keeps a person's edit of a fresh ticket from lowering the rate.
  const claimed = new Set(input.events.filter((e) => e.type === "task.claimed").map((e) => baseOf(e.taskId)));
  for (const [b, c] of cancelled) if (!out.has(b) && !alive.has(b) && claimed.has(b)) out.set(b, c);
  return [...out.values()].filter((u) => inWindow(u.at, w));
}

/** The interventions that belong to an ended task: before its merge (a merge by a person is itself one, written just after the record), or any of a cancelled one. */
function interventionsOf(input: MetricInput, u: Ended): Of<"human.intervention">[] {
  return ofType(input, "human.intervention").filter((h) => !isProjectAct(h) && baseOf(h.taskId) === u.base && (u.how === "cancelled" || h.seq < u.seq || h.kind === "merged_by_person"));
}

const isProjectAct = (h: Of<"human.intervention">): boolean => (PROJECT_KINDS as readonly string[]).includes(h.kind);

/** The acts on the project (breaker reset, base cursor reset, reverts cleared) that happened in the window, whichever task each one hangs on. */
export function projectActsIn(input: MetricInput, w: Window): Of<"human.intervention">[] {
  return ofType(input, "human.intervention").filter((h) => isProjectAct(h) && inWindow(h.at, w));
}

/** Before migration 10 only two commands wrote an intervention: a window that starts before that has too few of them to count. */
function sinceGuard(name: MetricName, input: MetricInput, w: Window): Metric | undefined {
  const since = input.interventionsSince;
  if (since === undefined) return undefined;
  if (since === null) return { name, status: "no_source", note: "the database does not say since when acts of a person are counted (an older schema): open it with this version of kiln first" };
  return w.from < since ? { name, status: "no_source", note: `acts of a person are counted only since ${since.toISOString()}, and this window starts before it: the number would be too good` } : undefined;
}

const NO_MERGE =  "no task was merged in the window (no task.merged event)";
const NO_END = "no task ended in the window (none merged, none cancelled)";

/**
 * Autonomous completion rate (spec 9: the share of tasks that reached MERGED with no person). Cohort (denominator): every task that
 * ended in the window, merged or cancelled. Numerator: those merged by the engine with no `human.intervention` on any version of the task.
 * Without any merge by the engine on record (it does not merge by itself yet) every merge is a person's: no value, and the reason.
 */
export function autonomousCompletionRate(input: MetricInput, w: Window): Metric {
  const guard = sinceGuard("autonomous_completion_rate", input, w);
  if (guard !== undefined) return guard;
  const ended = endedIn(input, w);
  if (ended.length === 0) return { name: "autonomous_completion_rate", status: "no_data", note: NO_END };
  if (ended.some((u) => u.how === "merged") && !ofType(input, "task.merged").some((m) => m.by === "engine")) {
    return { name: "autonomous_completion_rate", status: "no_source", note: "no merge by the engine was ever recorded (the engine does not merge by itself yet): every merge is a person's, so 0 % would say nothing" };
  }
  const clean = ended.filter((u) => u.how === "merged" && u.by === "engine" && interventionsOf(input, u).length === 0);
  return ratio("autonomous_completion_rate", clean.length, ended.length, "tasks that ended merged by the engine with no human.intervention, out of every task that ended (merged or cancelled)", NO_END);
}

/**
 * Human interventions per task. Cohort (denominator): every task that ended in the window, merged or cancelled, all versions of it as one.
 * Numerator: their `human.intervention` events, plus the acts on the project made in the window (they belong to no task). An act whose doer the engine could not name (`by: "unknown"`) counts like any other, as a person's.
 */
export function humanInterventionsPerTask(input: MetricInput, w: Window): Metric {
  const guard = sinceGuard("human_interventions_per_task", input, w);
  if (guard !== undefined) return guard;
  const ended = endedIn(input, w);
  const acts = projectActsIn(input, w).length;
  if (ended.length === 0) {
    return acts === 0
      ? { name: "human_interventions_per_task", status: "no_data", note: NO_END }
      : { name: "human_interventions_per_task", status: "count_only", value: acts, unit: "count", note: `${acts} act(s) on the project and no task ended in the window: the count is there, a rate per task is not` };
  }
  const n = ended.reduce((s, u) => s + interventionsOf(input, u).length, 0) + acts;
  return {
    name: "human_interventions_per_task", status: "value", value: n / ended.length, numerator: n, denominator: ended.length, unit: "count",
    note: `human.intervention events, per task that ended (merged or cancelled)${acts === 0 ? "" : `; includes ${acts} act(s) on the project (breaker, base cursor, reverts), counted in the window they happened`}`,
  };
}

/**
 * First-pass verify rate. Cohort: tasks whose first `run.verified` event is in the window. Numerator: those whose
 * first verify passed. Later verifies of the same task (after a fix) do not count.
 */
export function firstPassVerifyRate(input: MetricInput, w: Window): Metric {
  const first = [...firstPerTask(ofType(input, "run.verified")).values()].filter((e) => inWindow(e.at, w));
  return ratio("first_pass_verify_rate", first.filter((e) => e.passed).length, first.length, "tasks whose first run.verified passed", "no task had its first verify in the window (no run.verified event)");
}

/**
 * Evaluator catch rate (spec 9: the share of the evaluator's rejects that were right, as a person confirmed).
 * Cohort: `eval.verdict` events with `decision: "reject"` whose stamp is in the window. Denominator: those a person
 * judged, matched by task and head sha in `input.labels`. Numerator: the judged rejects labelled correct. A reject
 * nobody judged is not counted either way. No event carries the person's label yet, so `labels` is empty in
 * production and the metric reads "no data" until one does.
 */
export function evaluatorCatchRate(input: MetricInput, w: Window): Metric {
  const rejects = ofType(input, "eval.verdict").filter((e) => e.decision === "reject" && inWindow(e.at, w));
  const label = (e: Of<"eval.verdict">) => input.labels.find((l) => l.taskId === e.taskId && l.headSha === e.headSha);
  const judged = rejects.flatMap((e) => { const l = label(e); return l === undefined ? [] : [l]; });
  if (judged.length === 0) {
    return { name: "evaluator_catch_rate", status: "no_data", note: `${rejects.length} evaluator rejects in the window, none confirmed by a person (the event that carries the confirmation does not exist yet)` };
  }
  return {
    name: "evaluator_catch_rate", status: "value", value: judged.filter((l) => l.correct).length / judged.length, numerator: judged.filter((l) => l.correct).length,
    denominator: judged.length, unit: "ratio", note: `rejects judged by a person (${judged.length} of ${rejects.length} rejects in the window), share judged right`,
  };
}

/**
 * Revert rate. Cohort: tasks merged in the window. Numerator: those with a `task.reverted` event (at any time up to
 * now, so a later computation can show a higher number for the same day). Escaped defects without a revert have no source.
 */
export function revertRate(input: MetricInput, w: Window): Metric {
  const merged = mergedIn(input, w);
  const reverted = new Set(ofType(input, "task.reverted").map((e) => e.taskId));
  return ratio("revert_rate", merged.filter((m) => reverted.has(m.taskId)).length, merged.length, "merged tasks with a later task.reverted event; escaped defects that were not reverted have no source yet", NO_MERGE);
}

function mergedTasks(input: MetricInput, w: Window): { merged: Of<"task.merged">; task: TaskRow | undefined }[] {
  const byId = new Map(input.tasks.map((t) => [t.id, t]));
  return mergedIn(input, w).map((merged) => ({ merged, task: byId.get(merged.taskId) }));
}

/**
 * Cost per merged task: every valid `run.cost` event of the tasks merged in the window (any time), over their count.
 * A run with no valid `run.cost` event is not priced: it counts as 0 here, so the figure is a lower bound, and the
 * number of such runs is returned in `lowerBound` and shown next to the metric. Cost of tasks that were not merged is not counted.
 */
export function costPerMergedTask(input: MetricInput, w: Window): Metric {
  const merged = mergedIn(input, w);
  if (merged.length === 0) return { name: "cost_per_merged_task", status: "no_data", note: NO_MERGE };
  const ids = new Set(merged.map((m) => m.taskId));
  const costs = ofType(input, "run.cost").filter((c) => ids.has(c.taskId));
  const priced = new Set(costs.flatMap((c) => (c.runId === null ? [] : [c.runId])));
  const runs = input.runs.filter((r) => ids.has(r.taskId));
  const total = costs.reduce((s, c) => s + c.usd, 0);
  const unpriced = runs.filter((r) => !priced.has(r.id)).length;
  return {
    name: "cost_per_merged_task", status: "value", value: total / merged.length, numerator: total, denominator: merged.length, unit: "usd",
    note: "sum of run.cost of the merged tasks, per task; runs with no run.cost event count as 0", ...(unpriced > 0 ? { lowerBound: { unpricedRuns: unpriced, runs: runs.length } } : {}),
  };
}

/** Time per merged task: merge time minus the task's `created_at`, averaged over tasks merged in the window. A task with no valid created_at is counted as malformed, not used. */
export function timePerMergedTask(input: MetricInput, w: Window): Metric {
  const rows = mergedTasks(input, w);
  if (rows.length === 0) return { name: "time_per_merged_task", status: "no_data", note: NO_MERGE };
  const usable = rows.filter((r) => r.task?.createdAt != null && r.merged.at.getTime() >= r.task.createdAt.getTime());
  if (usable.length === 0) return { name: "time_per_merged_task", status: "no_data", note: "merged tasks have no usable created_at" };
  const total = usable.reduce((s, r) => s + (r.merged.at.getTime() - r.task!.createdAt!.getTime()), 0);
  return { name: "time_per_merged_task", status: "value", value: total / usable.length, numerator: total, denominator: usable.length, unit: "ms", note: "task.merged time minus tasks.created_at, per task" };
}

function blockedBySpec(e: ParsedEvent): boolean {
  if (e.type === "task.transition" && e.to === "NEEDS_CLARIFICATION") return true;
  return asBlock(e)?.failureClass === "spec";
}

/**
 * Blocked-by-spec rate. Cohort: tasks created in the window (`tasks.created_at`). Numerator: those with a
 * `task.transition` to NEEDS_CLARIFICATION, or a block (`task.blocked` or a transition to BLOCKED) with `failure_class: "spec"`
 * (the reason text is free text and is not read).
 */
export function blockedBySpecRate(input: MetricInput, w: Window): Metric {
  const created = input.tasks.filter((t) => t.createdAt !== null && inWindow(t.createdAt, w));
  const spec = new Set(input.events.filter(blockedBySpec).map((e) => e.taskId));
  return ratio("blocked_by_spec_rate", created.filter((t) => spec.has(t.id)).length, created.length, "tasks created in the window that needed clarification or were blocked with failure_class spec", "no task was created in the window");
}

export function computeMetrics(input: MetricInput, w: Window): Metric[] {
  return [
    autonomousCompletionRate(input, w), humanInterventionsPerTask(input, w), firstPassVerifyRate(input, w), evaluatorCatchRate(input, w),
    revertRate(input, w), costPerMergedTask(input, w), timePerMergedTask(input, w), blockedBySpecRate(input, w),
  ];
}
