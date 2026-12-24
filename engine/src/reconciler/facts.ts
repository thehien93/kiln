import type { StoreEvent, Task } from "../store/index.ts";
import { TRANSITION_EVENT } from "../state/index.ts";
import {
  T_CLAIMED, T_CLOSED_BY_ENGINE, T_NOTED, T_PR_CLOSED_BY_ENGINE, T_PR_CLOSE_REQUESTED, T_PR_OPENED, T_TICKET_SEEN,
} from "./events.ts";

export const MAX_TASK_EVENTS = 20_000;

const num = (e: StoreEvent, key: string): number | undefined => {
  const v = (e.payload as Record<string, unknown> | null)?.[key];
  return typeof v === "number" ? v : undefined;
};
const text = (e: StoreEvent, key: string): string | undefined => {
  const v = (e.payload as Record<string, unknown> | null)?.[key];
  return typeof v === "string" ? v : undefined;
};

/** What the store knows of one task. Built from its events; nothing here is read from GitHub. */
export interface TaskFacts {
  events: readonly StoreEvent[];
  everClaimed: boolean;
  prNumbers: readonly number[];
  engineClosedPr: boolean;
  seen: { hash: string; gate: string } | undefined;
  engineClosures: readonly { ticket: string; at: string }[];
  merged: readonly { mergeSha: string; builtOn: readonly string[] }[];
  /** The `event` of the last `task.transition`, and the detail of the last `head-diverged` one. */
  lastTransitionEvent: string | undefined;
  reportedForeignSha: string | undefined;
}

export function hasMarker(events: readonly StoreEvent[], type: string, key: string, value: unknown): boolean {
  return events.some((e) => e.type === type && (e.payload as Record<string, unknown> | null)?.[key] === value);
}

export const noted = (events: readonly StoreEvent[], key: string): boolean => hasMarker(events, T_NOTED, "key", key);

/** Reads the events of a task. More than MAX_TASK_EVENTS is an error: the caller treats the task as unknown. */
export function factsOf(events: readonly StoreEvent[]): TaskFacts {
  if (events.length > MAX_TASK_EVENTS) throw new RangeError(`task has more than ${MAX_TASK_EVENTS} events`);
  const merged: { mergeSha: string; builtOn: string[] }[] = [];
  const closures: { ticket: string; at: string }[] = [];
  let seen: TaskFacts["seen"];
  let last: string | undefined;
  let reported: string | undefined;
  for (const e of events) {
    if (e.type === "task.merged") {
      const p = e.payload as { mergeSha?: unknown; builtOn?: unknown } | null;
      if (typeof p?.mergeSha === "string" && Array.isArray(p.builtOn)) merged.push({ mergeSha: p.mergeSha, builtOn: p.builtOn.filter((s): s is string => typeof s === "string") });
    } else if (e.type === T_CLOSED_BY_ENGINE) {
      const ticket = text(e, "ticket");
      const at = text(e, "at");
      if (ticket !== undefined && at !== undefined) closures.push({ ticket, at });
    } else if (e.type === T_TICKET_SEEN) {
      const hash = text(e, "hash");
      const gate = text(e, "gate");
      if (hash !== undefined && gate !== undefined) seen = { hash, gate };
    } else if (e.type === TRANSITION_EVENT) {
      last = text(e, "event");
      if (last === "head-diverged") reported = text(e, "detail");
    }
  }
  return {
    events,
    everClaimed: events.some((e) => e.type === T_CLAIMED),
    prNumbers: events.filter((e) => e.type === T_PR_OPENED).map((e) => num(e, "number")).filter((n): n is number => n !== undefined),
    engineClosedPr: events.some((e) => e.type === T_PR_CLOSED_BY_ENGINE || e.type === T_PR_CLOSE_REQUESTED),
    seen, engineClosures: closures, merged, lastTransitionEvent: last, reportedForeignSha: reported,
  };
}

export const baseOf = (id: string): string => id.replace(/@v\d+$/, "");
/** The ticket ref of a task id `<project>#<ref>[@vN]`. */
export function ticketRefOf(task: Pick<Task, "id">): string {
  const m = /#([^@#]+)(?:@v\d+)?$/.exec(task.id);
  if (m?.[1] === undefined) throw new TypeError(`task id ${JSON.stringify(task.id)} has no ticket ref`);
  return m[1];
}
