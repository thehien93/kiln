import { TrackerError } from "../tracker/index.ts";
import { emit } from "./step.ts";
import type { ReconcilerDeps, TickReport } from "./types.ts";

/** An outage ends the writes of the tick; a refusal for one ticket touches only that ticket. */
export type FailureKind = "outage" | "ticket";

/** Statuses of the 4xx range that say "the tracker is not working or not letting us in", not "this ticket refuses". */
const OUTAGE_4XX = new Set([401, 408, 429]);

/**
 * The tracker's answer says which it is. 404 and 410 (the ticket is gone), 403 (no right on it), 422 and 423 (locked, not
 * settable) are the ticket's own; a network error, a timeout, a rate limit, a 5xx and a 401 are the tracker's. What is not
 * known is an outage: it stops the tick, which costs one request, instead of one finding per ticket.
 */
export function classify(e: unknown): FailureKind {
  if (!(e instanceof TrackerError)) return "outage";
  if (e.code === "NOT_FOUND") return "ticket";
  if (e.code === "UNEXPECTED_STATUS" && e.status !== undefined && e.status >= 400 && e.status < 500 && !OUTAGE_4XX.has(e.status)) return "ticket";
  return "outage";
}

/** Ticks a refused ticket waits after its n-th failure in a row, at most this many. */
const MAX_WAIT = 64;

interface Refused { n: number; until: number; told: boolean }

/**
 * What the phase duty remembers between ticks, per engine (keyed by its deps):
 * - `down`: the tracker is reported down (one finding when it goes down, one when it is back);
 * - `ended`: an outage already ended the writes of this tick;
 * - `skipThrough`: the next tick starts behind the ticket that failed, so one ticket that fails with an outage cannot starve the rest;
 * - `suspects`: tickets that failed with an outage; when a write for another ticket then works, they were the problem, not the tracker;
 * - `refused`: tickets with a backoff of their own.
 */
interface Health {
  down: boolean;
  tick: number;
  report: TickReport | undefined;
  ended: boolean;
  /** A write worked earlier in this tick: the tracker answered, so a failure after it is more likely the ticket's. */
  wroteThisTick: boolean;
  skipThrough: number | undefined;
  next: number | undefined;
  suspects: Set<string>;
  refused: Map<string, Refused>;
}

const all = new WeakMap<object, Health>();

function healthOf(d: ReconcilerDeps, report: TickReport): Health {
  let h = all.get(d);
  if (h === undefined) {
    h = { down: false, tick: 0, report: undefined, ended: false, wroteThisTick: false, skipThrough: undefined, next: undefined, suspects: new Set(), refused: new Map() };
    all.set(d, h);
  }
  if (h.report !== report) {
    h.report = report;
    h.tick++;
    h.ended = false;
    h.wroteThisTick = false;
    h.skipThrough = h.next;
    h.next = undefined;
  }
  return h;
}

/** Whether a write for this task (at this place in the tick's order) may be tried now. */
export function mayWrite(d: ReconcilerDeps, report: TickReport, taskId: string, index: number): boolean {
  const h = healthOf(d, report);
  if (h.ended) return false;
  const r = h.refused.get(taskId);
  if (r !== undefined && h.tick < r.until) return false;
  if (h.skipThrough !== undefined) {
    if (index <= h.skipThrough) return false;
    h.skipThrough = undefined;
  }
  return true;
}

/** The task needs no write: whatever was remembered about it goes. */
export function settled(d: ReconcilerDeps, report: TickReport, taskId: string): void {
  const h = healthOf(d, report);
  h.refused.delete(taskId);
  h.suspects.delete(taskId);
}

/** The tracker answered (a write worked, or it refused this one ticket): a tracker reported down is reported up. */
function answered(d: ReconcilerDeps, h: Health, report: TickReport, taskId: string): void {
  if (!h.down) return;
  h.down = false;
  emit(d, report, { taskId, phase: "phase", code: "tracker-up", detail: "the tracker answers again" });
}

export function wrote(d: ReconcilerDeps, report: TickReport, taskId: string): void {
  const h = healthOf(d, report);
  answered(d, h, report, taskId);
  h.wroteThisTick = true;
  h.refused.delete(taskId);
  h.suspects.delete(taskId);
  for (const s of h.suspects) h.refused.set(s, { n: 0, until: 0, told: false });
  h.suspects.clear();
}

function detailOf(want: string, e: unknown): string {
  if (!(e instanceof Error)) return `${want}: error`;
  const status = e instanceof TrackerError && e.status !== undefined ? ` ${e.status}` : "";
  return `${want}: ${e.name}${status}`;
}

export function failed(d: ReconcilerDeps, report: TickReport, taskId: string, index: number, want: string, e: unknown): void {
  const h = healthOf(d, report);
  const known = h.refused.has(taskId);
  if (classify(e) === "outage" && !known) {
    const repeat = h.suspects.has(taskId);
    h.ended = true;
    h.next = index;
    h.suspects.add(taskId);
    if (!h.down && (!h.wroteThisTick || repeat)) emit(d, report, { taskId, phase: "phase", code: "tracker-down", detail: detailOf(want, e) });
    if (!h.wroteThisTick || repeat) h.down = true;
    return;
  }
  answered(d, h, report, taskId);
  const n = (h.refused.get(taskId)?.n ?? 0) + 1;
  const told = h.refused.get(taskId)?.told ?? false;
  h.refused.set(taskId, { n, until: h.tick + Math.min(2 ** n, MAX_WAIT), told: true });
  h.suspects.delete(taskId);
  if (!told) emit(d, report, { taskId, phase: "phase", code: "ticket-refused", detail: detailOf(want, e) });
}
