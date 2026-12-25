import { readinessAnswerKey } from "./driver-keys.ts";
import type { StoreEvent } from "../store/index.ts";

/** Event types the intake driver writes on the task row. All are written by the driver and read only here and by the reconciler's `ticket.seen`. */
export const T_ANSWER = "intake.answer";
export const T_FAILED = "intake.failed";
export const T_SEEN = "ticket.seen";
export const T_TRANSITION = "task.transition";
export const T_CLAIMED = "task.claimed";
export const T_PARKED = "intake.parked";
export const RUN_ROLE = "readiness";

/**
 * Paid calls that ended in a failure for the SAME text, after which the ticket waits for a person (an edit changes the text, so
 * the count starts again) or for one day, whichever comes first. A model that fails at every pass cannot spend more than this.
 */
export const MAX_PAID_FAILURES = 3;
export const PARK_MS = 24 * 3_600_000;

/** Failures in a row before a person is told. The retries go on after that, slowly (no dead end). */
export const FAILURES_BEFORE_SIGNAL = 3;
export const BACKOFF_BASE_MS = 60_000;
export const BACKOFF_MAX_MS = 3_600_000;
/** Most events of one task the driver reads. More is "unknown": the task is left alone and reported. */
export const MAX_DRIVER_EVENTS = 5_000;

export type FailureKind = "tracker" | "model" | "bad-answer" | "store" | "task-id" | "unexpected";

const obj = (e: StoreEvent): Record<string, unknown> => (typeof e.payload === "object" && e.payload !== null ? (e.payload as Record<string, unknown>) : {});

/** Failures since the last transition of the task (an edit goes through a transition, so a new text starts at zero). */
export function failuresSince(events: readonly StoreEvent[]): { count: number; lastAt: string | undefined } {
  let count = 0;
  let lastAt: string | undefined;
  for (const e of events) {
    if (e.type === T_TRANSITION) { count = 0; lastAt = undefined; }
    else if (e.type === T_FAILED) { count += 1; lastAt = e.at; }
  }
  return { count, lastAt };
}

/** Paid calls that failed for this content hash, and when the last one did. */
export function paidFailures(events: readonly StoreEvent[], hash: string): { count: number; lastAt: string | undefined } {
  let count = 0;
  let lastAt: string | undefined;
  for (const e of events) {
    const p = obj(e);
    if (e.type === T_FAILED && p.paid === true && p.hash === hash) { count += 1; lastAt = e.at; }
  }
  return { count, lastAt };
}

/** Wait before the next try after `count` failures: 1 minute, doubling, at most 1 hour. */
export const backoffMs = (count: number): number => (count <= 0 ? 0 : Math.min(BACKOFF_BASE_MS * 2 ** Math.min(count - 1, 20), BACKOFF_MAX_MS));

/** The stored, validated answer for this text and model, if one exists (the latest wins). It is what makes a text never paid for twice. */
export function storedAnswer(events: readonly StoreEvent[], hash: string, model: string): string | undefined {
  let found: string | undefined;
  for (const e of events) {
    const p = obj(e);
    if (e.type === T_ANSWER && p.key === readinessAnswerKey(hash, model) && typeof p.answer === "string") found = p.answer;
  }
  return found;
}

export function lastSeen(events: readonly StoreEvent[]): { hash: string; gate: string } | undefined {
  let seen: { hash: string; gate: string } | undefined;
  for (const e of events) {
    const p = obj(e);
    if (e.type === T_SEEN && typeof p.hash === "string" && typeof p.gate === "string") seen = { hash: p.hash, gate: p.gate };
  }
  return seen;
}

export const everClaimed = (events: readonly StoreEvent[]): boolean => events.some((e) => e.type === T_CLAIMED);
