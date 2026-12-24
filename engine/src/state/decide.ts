import { sanitize } from "../context/fence.ts";
import { PRE_MERGE_RUNNING, TABLE, type Cond, type Row } from "./table.ts";
import {
  EVENTS, MAX_DETAIL, RESUME_STAGES, STAGES, STATES,
  type Action, type CeilingReason, type DecideContext, type FailureClass, type Decision, type EngineEvent, type Refusal, type RefusalCode,
  type ResumeStage, type Stage, type State, type TaskView, type Transition,
} from "./types.ts";

const refuse = (code: RefusalCode, message: string): Refusal => ({ kind: "refused", code, message });
const isNonNegInt = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0;
const has = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === "string" && (list as readonly string[]).includes(v);

function checkTask(t: TaskView): Refusal | null {
  if (!has(STATES, t.state)) return refuse("unknown-state", `unknown state ${JSON.stringify(t.state)}`);
  if (t.stage !== null && !has(STAGES, t.stage)) return refuse("invalid-task", `unknown stage ${JSON.stringify(t.stage)}`);
  if (t.resumeStage !== null && !has(RESUME_STAGES, t.resumeStage)) return refuse("invalid-task", `unknown resume stage ${JSON.stringify(t.resumeStage)}`);
  if ((t.state === "RUNNING") !== (t.stage !== null)) return refuse("invalid-task", `stage ${String(t.stage)} does not fit state ${t.state}`);
  for (const k of ["attempts", "infra", "runs", "maxRuns", "mergeLaps"] as const) {
    if (!isNonNegInt(t[k])) return refuse("invalid-task", `${k} must be a non-negative integer`);
  }
  return null;
}

const BOOLS = ["budgetExhausted", "everClaimed", "depsSatisfied", "skipsPlan", "newStepsDone", "oopsUsed", "contractObjectedBefore", "hasOpenPr", "closedByEngine", "hasMergedEvent"] as const;

function checkContext(c: DecideContext): Refusal | null {
  if (typeof c.redact !== "function") return refuse("invalid-context", "redact must be a function");
  for (const k of BOOLS) if (typeof c[k] !== "boolean") return refuse("invalid-context", `${k} must be a boolean`);
  for (const k of ["maxAttempts", "maxInfra", "maxMergeLaps"] as const) {
    if (!isNonNegInt(c.limits?.[k])) return refuse("invalid-context", `limits.${k} must be a non-negative integer`);
  }
  if (c.blockedFrom !== null && !has(STATES, c.blockedFrom)) return refuse("invalid-context", "blockedFrom must be a state or null");
  if (c.blockedReason !== null && typeof c.blockedReason !== "string") return refuse("invalid-context", "blockedReason must be a string or null");
  return null;
}

function holds(c: Cond, t: TaskView, ctx: DecideContext): boolean {
  const v = (c.src === "task" ? (t as unknown as Record<string, unknown>)[c.key] : (ctx as unknown as Record<string, unknown>)[c.key]);
  const inList = (x: unknown) => (Array.isArray(x) ? x.includes(v) : x === v);
  return (c.is === undefined || inList(c.is)) && (c.not === undefined || !inList(c.not));
}

function matches(r: Row, t: TaskView, e: string): boolean {
  return r.event === e && (r.from as readonly string[]).includes(t.state) && (t.state !== "RUNNING" || !r.stage || r.stage.includes(t.stage as Stage));
}

function bump(v: number, how: Row["attempts"]): number {
  return how === "inc" ? v + 1 : how === "reset" ? 0 : v;
}

/**
 * The one place that decides a ceiling (spec 4.2 "attempts ≥ max_attempts · reserve run mới sẽ vượt max_runs · infra ≥
 * max_infra_retries · budget hết", plus max_merge_laps of the merge queue row). Order of reasons: attempts, runs, infra,
 * merge laps, budget. `runs` counts only when the transition spawns an agent (a run is reserved before each spawn).
 */
export function ceilingHit(t: TaskView, next: { attempts: number; infra: number; mergeLaps: number }, spawns: boolean, ctx: DecideContext): CeilingReason | null {
  if (next.attempts >= ctx.limits.maxAttempts) return "max-attempts";
  if (spawns && t.runs + 1 > t.maxRuns) return "max-runs";
  if (next.infra >= ctx.limits.maxInfra) return "max-infra";
  if (next.mergeLaps > ctx.limits.maxMergeLaps) return "max-merge-laps";
  if (ctx.budgetExhausted) return "budget";
  return null;
}

/** Where a blocked task resumes: the stage it was blocked in, kept in `resume_stage` (VERIFYING and EVALUATING re-verify). */
function resumeOnBlock(t: TaskView): ResumeStage | null {
  if (t.state === "RUNNING") return t.stage as Stage;
  if (t.state === "VERIFYING" || t.state === "EVALUATING") return "verify";
  return t.resumeStage as ResumeStage | null;
}

function stageOf(r: Row, t: TaskView, to: State): Stage | null {
  if (to !== "RUNNING") return null;
  const s = r.stageEffect === "keep" ? t.stage : r.stageEffect === "from-resume" ? t.resumeStage : r.stageEffect === "clear" ? null : r.stageEffect;
  return s as Stage | null;
}

function resumeOf(r: Row, t: TaskView): ResumeStage | null {
  switch (r.resumeEffect) {
    case "clear": return null;
    case "keep": return t.resumeStage as ResumeStage | null;
    case "on-block": return t.state === "BLOCKED" ? (t.resumeStage as ResumeStage | null) : resumeOnBlock(t);
    default: return r.resumeEffect;
  }
}

function pickRow(t: TaskView, e: string, ctx: DecideContext): Row | Refusal {
  const byPosition = TABLE.filter((r) => matches(r, t, e));
  if (byPosition.length === 0) return refuse("no-such-transition", `no transition from ${t.state}${t.stage ? `[${t.stage}]` : ""} on ${e}`);
  const ok = byPosition.filter((r) => r.when.every((c) => holds(c, t, ctx)));
  if (ok.length === 0) return refuse("guard-failed", `${e} from ${t.state} is not allowed in this situation`);
  const top = Math.max(...ok.map((r) => r.priority));
  const best = ok.filter((r) => r.priority === top);
  if (best.length > 1) throw new Error(`ambiguous transition table: ${best.map((r) => r.id).join(", ")} match ${t.state} ${e}`);
  return best[0] as Row;
}

function cancelActions(from: State, to: State, actions: readonly Action[]): readonly Action[] {
  // Spec 4.2 "Quy tắc chung khi vào CANCELLED": every entry into CANCELLED withdraws the task and closes the open PR.
  if (to !== "CANCELLED" || from === "CANCELLED") return actions;
  return [...new Set<Action>([...actions, "withdraw-from-merge-queue", "close-open-pr"])];
}

/**
 * The failure class (spec 4.4) of a ceiling. Budget and runs are `policy` ("vượt budget"), infra is `infra`, merge laps are
 * `conflict`. An attempts ceiling takes the class of the event that reached it.
 */
const ATTEMPT_CLASS: Readonly<Record<string, FailureClass>> = {
  "verify-fail": "verify", "verify-timeout": "verify", "setup-fail-agent": "verify", "reject": "evaluate",
  "replan": "spec", "partial": "spec", "rebase-redo": "conflict", "rebase-conflict": "conflict",
};

function ceilingClass(hit: CeilingReason, event: string): FailureClass {
  if (hit === "max-infra") return "infra";
  if (hit === "budget" || hit === "max-runs") return "policy";
  if (hit === "max-merge-laps") return "conflict";
  return ATTEMPT_CLASS[event] ?? "verify";
}

/** Free text of an event: sanitize, then redact, then cut to `max` UTF-8 bytes at a character boundary. */
export function cleanText(text: string, redact: (t: string) => string, max: number): string {
  const out = redact(sanitize(text));
  let bytes = 0;
  let end = 0;
  for (const ch of out) {
    bytes += Buffer.byteLength(ch);
    if (bytes > max) break;
    end += ch.length;
  }
  return out.slice(0, end);
}

const NO_CEILING_TARGETS: readonly State[] = ["BLOCKED", "CANCELLED", "MERGED"];

/** Decide the transition for `event` on `task`: the next position and counters, or a typed refusal. Pure: it writes nothing. */
export function decide(task: TaskView, event: EngineEvent, ctx: DecideContext): Decision {
  const bad = checkTask(task) ?? checkContext(ctx);
  if (bad) return bad;
  if (!has(EVENTS, event.name)) return refuse("unknown-event", `unknown event ${JSON.stringify(event.name)}`);
  const row = pickRow(task, event.name, ctx);
  if (!("id" in row)) return row;
  const from = task.state as State;
  let to: State = row.to === "same" ? from : row.to;
  let blockReason = row.reason;
  let failureClass = row.failureClass;
  const next = { attempts: bump(task.attempts, row.attempts), infra: bump(task.infra, row.infra), mergeLaps: bump(task.mergeLaps, row.mergeLaps) };
  let rowId = row.id;
  const subject = row.ceilingOnly || (row.ceilings && PRE_MERGE_RUNNING.includes(from) && !NO_CEILING_TARGETS.includes(to));
  if (subject) {
    const hit = ceilingHit(task, next, row.ceilingOnly || row.spawns, ctx);
    if (row.ceilingOnly && !hit) return refuse("no-ceiling-hit", "no ceiling is reached");
    if (hit) {
      to = "BLOCKED";
      blockReason = hit;
      failureClass = ceilingClass(hit, event.name);
      rowId = row.ceilingOnly ? row.id : `ceiling:${row.id}`;
    }
  }
  const blocked = to !== (row.to === "same" ? from : row.to);
  const asRow: Row = blocked ? { ...row, resumeEffect: "on-block", stageEffect: "clear", maxRunsBonus: false, actions: [] } : row;
  const base = {
    kind: "transition" as const, rowId, from, event: event.name,
    stage: stageOf(asRow, task, to),
    resumeStage: resumeOf(asRow, task),
    ...next,
    maxRuns: row.maxRunsBonus && !blocked ? task.maxRuns + Math.ceil(task.maxRuns / 2) : task.maxRuns,
    actions: cancelActions(from, to, blocked ? [] : row.actions),
    ...(typeof event.detail === "string" && event.detail.length > 0 ? { detail: cleanText(event.detail, ctx.redact, MAX_DETAIL) } : {}),
  };
  if (to !== "BLOCKED") return { ...base, to };
  if (!blockReason || !failureClass) throw new Error(`row ${row.id} reached BLOCKED without a reason and a failure class`);
  return { ...base, to, reason: cleanText(blockReason, ctx.redact, MAX_DETAIL), failureClass };
}
