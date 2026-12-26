import { EVENTS } from "../state/index.ts";

// Names the reconciler uses: the event names that other modules propose mapped to the table of spec 4.2, and the
// event types it writes itself. One place, so a test can check every target against `EVENTS` of the state module.

/** What `pr/` and `intake/` call an event, and the name of the same row in the state table. */
export const PROPOSED_EVENT: Readonly<Record<string, string>> = Object.freeze({
  "pr-closed-by-human": "pr-closed",
  "foreign-push": "head-diverged",
  "ticket-updated": "ticket-edited",
  "ticket-edited": "ticket-edited",
  "ticket-cancelled": "ticket-cancelled",
  "merged-externally": "merged-externally",
  "revert-detected": "revert-detected",
  "deps-unsatisfied": "deps-unsatisfied",
});

export function tableEvent(proposed: string): string {
  if ((EVENTS as readonly string[]).includes(proposed)) return proposed;
  const name = PROPOSED_EVENT[proposed];
  if (name === undefined) throw new TypeError(`no table event for ${JSON.stringify(proposed)}`);
  return name;
}

// Event types of the frozen contract.
export const T_MERGED = "task.merged";
export const T_REVERTED = "task.reverted";
export const T_CLAIMED = "task.claimed";
export const T_PR_OPENED = "pr.opened";
export const T_CLOSED_BY_ENGINE = "ticket.closed_by_engine";
/** Written by Finalize (run/finalize.ts, run/state.ts, run/summary.ts): the PR is linked to its ticket, the loop ended its pass, the evaluator's decision with its head. */
export const T_PR_LINKED = "pr.linked";
export const T_COMPLETED = "task.completed";
export const T_FINDINGS = "eval.findings";

// Event types of the reconciler: markers that make a duty a no-op the second time (each is written AFTER its action).
/** The hash of the ticket text and the gate labels the task was last taken from: `{ hash, gate }`. */
export const T_TICKET_SEEN = "ticket.seen";
/** `{ number }`: the engine is about to close this PR itself (cancel). Its own close is not a person's. */
export const T_PR_CLOSE_REQUESTED = "pr.close_requested";
export const T_PR_CLOSED_BY_ENGINE = "pr.closed_by_engine";
/** `{ phase }`: the phase the engine last brought the ticket to (claimed, review, blocked, done). Written AFTER the tracker call; a person's label change is never compared with it. */
export const T_TICKET_PHASE = "ticket.phase";
export const T_PHASE_NOTICED = "ticket.phase_noticed";
/** `{ key }`: a comment and a signal for a ticket edit or close that nobody trusted, or for edited-after-merge. */
export const T_NOTED = "reconciler.noted";
/** `{ dep, kind, trigger }`: the dependent was told that a prerequisite is gone (spec 3). */
export const T_DEPS_NOTIFIED = "deps.notified";
/** `{ supersedes, fromBranch, branch, hash, gate }`: written with the row of the next version. */
export const T_VERSION_CREATED = "task.version_created";
