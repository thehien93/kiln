import type { DatabaseSync } from "node:sqlite";
import { StoreError } from "./errors.ts";
import type { Store } from "./store.ts";

/**
 * The acts of a person that count in the metrics (spec 9: "human interventions per task", "autonomous completion rate"). Each one
 * is ONE `human.intervention` event with its kind, written by this module and nowhere else (a ratchet reads the sources), and for
 * an act that moves a task in the same transaction as the effect, so it is there exactly when the effect is, also after a crash.
 */
export const INTERVENTION_KINDS = [
  /** `kiln breaker reset`. */
  "breaker_reset",
  /** A person set the base cursor of a project at the tip. */
  "base_cursor_reset",
  /** `kiln reverts clear`. */
  "reverts_cleared",
  /** A person resumed a BLOCKED task (also with a head of their own). */
  "resume",
  /** A person asked for changes on the PR (#198). The state table's event `changes-requested` writes this kind by itself. */
  "changes_requested",
  /** A person merged the PR. */
  "merged_by_person",
  /** A person edited a ticket after its first claim: the task ends and the next version starts. */
  "new_version_after_claim",
  /** A person gave up a BLOCKED task. */
  "abandon",
] as const;
export type InterventionKind = (typeof INTERVENTION_KINDS)[number];

/**
 * The kinds that are acts on a PROJECT, not on a task: the event is stored on a task of the project (the breaker reads its reset there),
 * but the metrics count it in the window in which it happened, on a line of its own, never as part of the task it hangs on.
 */
export const PROJECT_KINDS: readonly InterventionKind[] = Object.freeze(["breaker_reset", "base_cursor_reset", "reverts_cleared"] as InterventionKind[]);

/**
 * What is NOT an intervention, so nobody adds it later by accident. A person doing these is the way the engine is meant to be used.
 */
export const NOT_INTERVENTIONS = Object.freeze({
  first_label: "the ready label a person puts on a ticket: it is the request, not help",
  approval: "an approval of a PR, or the review the policy asks for: it is part of the path, a request for changes is the act that counts",
  status_read: "`kiln status`, `kiln report` and every other read: nothing changes",
  ticket_closed: "a person closing the ticket or the PR cancels the task: it never reaches a merge, so no metric reads it",
  project_switch: "`kiln pause` and `kiln resume` set a flag of the whole project, not the way of one task",
});

/** The state table's events that are a person's act, and the kind each one writes. `merged-externally` counts only when the merge was a person's. */
const TRANSITION_KIND: Readonly<Record<string, InterventionKind | undefined>> = Object.freeze({
  resume: "resume",
  "changes-requested": "changes_requested",
  "merged-externally": "merged_by_person",
  abandon: "abandon",
  "ticket-edited": "new_version_after_claim",
});

/** The doer of an act the engine cannot name. The report counts it as a person's, never as the engine's, and shows how many there are. */
export const UNKNOWN = "unknown";

export type InterventionPayload = { kind: InterventionKind; by: string } & Record<string, unknown>;

/** The payload of an intervention; the kind and the doer are checked here. */
export function interventionPayload(kind: InterventionKind, by: string, extra: Record<string, unknown> = {}): InterventionPayload {
  if (!(INTERVENTION_KINDS as readonly string[]).includes(kind)) throw new StoreError("INVALID_ARGUMENT", `${JSON.stringify(kind)} is not a kind of human.intervention`);
  if (typeof by !== "string" || by === "") throw new StoreError("INVALID_ARGUMENT", "an intervention names who did it");
  return { ...extra, kind, by };
}

/** Writes one intervention inside the caller's transaction. */
export function insertIntervention(db: DatabaseSync, taskId: string, now: string, payload: InterventionPayload): void {
  db.prepare("INSERT INTO events (task_id, run_id, type, payload, at) VALUES (?, NULL, 'human.intervention', ?, ?)").run(taskId, JSON.stringify(payload), now);
}

/**
 * Called by every transition write, in its transaction. A person's transition writes its intervention here, so no caller can
 * forget it and none can write it without the effect. `ticket-edited` counts only when it ends the task (after the first claim).
 */
export function interventionOfTransition(db: DatabaseSync, taskId: string, payload: { event?: unknown; from?: unknown; to?: unknown }, actor?: string): InterventionPayload | undefined {
  const event = typeof payload.event === "string" ? payload.event : "";
  const kind = Object.hasOwn(TRANSITION_KIND, event) ? TRANSITION_KIND[event] : undefined;
  if (kind === undefined) return undefined;
  if (event === "ticket-edited" && payload.to !== "CANCELLED") return undefined;
  const by = actor ?? UNKNOWN;
  if (event === "merged-externally") {
    const last = db.prepare("SELECT payload FROM events WHERE task_id = ? AND type = 'task.merged' ORDER BY seq DESC LIMIT 1").get(taskId) as { payload: string } | undefined;
    if ((last === undefined ? undefined : (JSON.parse(last.payload) as { by?: unknown }).by) !== "human") return undefined;
  }
  return interventionPayload(kind, by, { event, from: payload.from, to: payload.to });
}

/**
 * A merge by a person of a task that is already CANCELLED: no transition follows (the task stays cancelled), so the merge record
 * and its intervention are written together here, in one transaction.
 */
export function appendMergeByPerson(store: Store, taskId: string, merged: Record<string, unknown>, by: string | undefined): void {
  store.transaction((db, now) => {
    db.prepare("INSERT INTO events (task_id, run_id, type, payload, at) VALUES (?, NULL, 'task.merged', ?, ?)").run(taskId, JSON.stringify(merged), now);
    insertIntervention(db, taskId, now, interventionPayload("merged_by_person", by ?? UNKNOWN, { event: "merged-externally", from: "CANCELLED", to: "CANCELLED" }));
  });
}
