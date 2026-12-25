import { assertRefName, assertSha } from "../git/index.ts";
import type { Store } from "../store/index.ts";
import { CheckpointError } from "./errors.ts";
import type { Omitted } from "./output-paths.ts";

export const ASSIGNED_EVENT = "run.assigned";
export const CHECKPOINT_EVENT = "run.checkpoint";

/**
 * Everything a recovery after an engine crash (and a crash handoff) needs, written to the store BEFORE the agent
 * is spawned (spec H8). After a crash nothing else knows it: the store has no cross-task query and the slot only
 * has its name.
 */
export interface Assignment {
  /** Project id of the slot (`slotId` belongs to it). */
  projectId: string;
  slotId: string;
  /** Run label used in trailers and handoffs, e.g. `r-0004`. */
  runLabel: string;
  role: string;
  attempt: number;
  agent: { runtime: "claude" | "codex"; model: string };
  /** The SHA the workspace was cloned at, and the parent of the checkpoint. */
  assignedSha: string;
  /** Task branch in engine.git, `refs/heads/kiln/...`. */
  ref: string;
}

export interface CheckpointRecord {
  commit: string;
  restores: { path: string; action: string; reason: string }[];
  /** New files under the output paths that the commit does not hold (absent in events of before #199). */
  omitted?: Omitted;
}

type EventStore = Pick<Store, "appendEvent" | "listEvents">;

export function recordAssignment(store: EventStore, taskId: string, runId: number, a: Assignment): void {
  check(a);
  store.appendEvent({ taskId, runId, type: ASSIGNED_EVENT, payload: a });
}

function check(a: Assignment): void {
  assertSha(a.assignedSha, "assignedSha");
  assertRefName(a.ref, "ref");
  if (!a.ref.startsWith("refs/heads/kiln/")) throw new CheckpointError("BAD_REQUEST", "ref must be under refs/heads/kiln/");
  for (const k of ["projectId", "slotId", "runLabel", "role"] as const) {
    if (typeof a[k] !== "string" || a[k] === "") throw new CheckpointError("BAD_REQUEST", `assignment.${k} is missing`);
  }
}

/** The assignment of one run, or undefined when none was recorded (the run never reached spawn). */
export function readAssignment(store: EventStore, taskId: string, runId: number): Assignment | undefined {
  const e = store.listEvents(taskId).filter((x) => x.runId === runId && x.type === ASSIGNED_EVENT).pop();
  if (e === undefined) return undefined;
  const a = e.payload as Assignment;
  check(a);
  return a;
}

export const MAX_RECORDED_RESTORES = 50;

/** The event is kept forever: at most the first 50 restores, plus how many there were. */
export function recordCheckpoint(store: EventStore, taskId: string, runId: number | undefined, r: CheckpointRecord): void {
  const payload = { commit: r.commit, restores: r.restores.slice(0, MAX_RECORDED_RESTORES), restoresTotal: r.restores.length, ...(r.omitted === undefined ? {} : { omitted: r.omitted }) };
  store.appendEvent({ taskId, ...(runId === undefined ? {} : { runId }), type: CHECKPOINT_EVENT, payload });
}

export function readCheckpointRecord(store: EventStore, taskId: string, commit: string): CheckpointRecord | undefined {
  const e = store.listEvents(taskId).filter((x) => x.type === CHECKPOINT_EVENT && (x.payload as CheckpointRecord).commit === commit).pop();
  return e === undefined ? undefined : (e.payload as CheckpointRecord);
}
