import { IntakeError } from "./errors.ts";
import { TERMINAL_STATES } from "./types.ts";
import type { TaskStateName } from "./types.ts";
import type { EngineClosure, TicketClosure } from "../tracker/types.ts";

export type ClosedDecision =
  | { action: "none"; reason: "open" | "terminal" }
  | { action: "ignore"; reason: "closed-by-engine" | "closed-by-merge" | "already-merged" | "untrusted-closer" }
  | {
      action: "cancel";
      /** `event` for the transition row "ticket closed" of spec 4.2; the target state is CANCELLED, the branch is kept. */
      event: "ticket-cancelled";
      to: "CANCELLED";
      reason: "closed-by-person" | "not-planned";
    };

export type DecideClosedInput = {
  state: TaskStateName;
  ticketUrl: string;
  closure: TicketClosure;
  /** Every `ticket.closed_by_engine` event of the task: the engine's own record of the closes it made (spec 7.2). */
  engineClosures: readonly EngineClosure[];
  /** The PR of THIS task is merged, as the PR-sync read it from GitHub just now. Needed to tell its "Closes #N" from a stranger's. */
  taskPrMerged: boolean;
  /** The closer is a person with write access now (`readTicketSnapshot`). A stranger can close their own ticket; that never cancels work (owner's rule for public repositories). */
  closeTrusted: boolean;
};

/**
 * Spec 4.2, row "ticket closed". Who closed it is told by the engine's own action record, NEVER by the actor: when the
 * tracker credential is the maintainer's, the engine and the maintainer are the same login, so the record is the only evidence.
 *  - closed as `not_planned` (or anything but `completed`): cancel, also when the engine's record matches. The engine only closes as completed.
 *  - the record has this ticket at exactly this `closedAt`: the engine's close, ignored. A later close by a person has another time.
 *  - the latest close came with a commit (a merged PR saying "Closes #N") and the task's own PR is merged: ignored.
 *  - anything else, including a close that cannot be explained: cancel. A person can reopen; a run that nobody wants costs money.
 * Window in which the record is not there: between GitHub accepting the engine's close and the record being written. The
 * engine only closes after the merge, and MERGED, LEARNING and the terminal states are never cancelled by this row, so a crash there changes nothing.
 */
export function decideTicketClosed(input: DecideClosedInput): ClosedDecision {
  if (TERMINAL_STATES.includes(input.state)) return { action: "none", reason: "terminal" };
  if (input.closure.open) return { action: "none", reason: "open" };
  if (input.state === "MERGED" || input.state === "LEARNING") return { action: "ignore", reason: "already-merged" };
  const { closedAt, stateReason, viaCommit } = input.closure;
  const wouldCancel = !(stateReason === "completed" && (input.engineClosures.some((c) => c.ticket === input.ticketUrl && c.at === closedAt) || (viaCommit && input.taskPrMerged)));
  if (wouldCancel && !input.closeTrusted) return { action: "ignore", reason: "untrusted-closer" };
  if (stateReason !== "completed") {
    return { action: "cancel", event: "ticket-cancelled", to: "CANCELLED", reason: stateReason === "not_planned" ? "not-planned" : "closed-by-person" };
  }
  if (input.engineClosures.some((c) => c.ticket === input.ticketUrl && c.at === closedAt)) return { action: "ignore", reason: "closed-by-engine" };
  if (viaCommit && input.taskPrMerged) return { action: "ignore", reason: "closed-by-merge" };
  return { action: "cancel", event: "ticket-cancelled", to: "CANCELLED", reason: "closed-by-person" };
}

export type EditDecision =
  | { action: "none" }
  /** Spec 3: before the first claim there is no branch. Same version, `task.yaml` is rewritten, the gate runs again. Event of #29's table: `ticket-edited` with `everClaimed: false`. */
  | { action: "reintake"; event: "ticket-edited"; everClaimed: false; to: "INTAKE"; version: number }
  /** Spec 3: after a claim `task.yaml` stays. The run is cancelled and the ticket is read again as the next version. */
  | { action: "cancel-and-reintake"; event: "ticket-edited"; everClaimed: true; to: "CANCELLED"; nextVersion: number }
  /**
   * No transition: a comment and a signal. After the merge the code is in. After a claim, a change by an account without
   * write access neither cancels the run nor makes a version: the run goes on with the approved `task.yaml` (addition to the spec).
   */
  | { action: "signal"; reason: "edited-after-merge" | "untrusted-edit" };

export type DecideEditInput = {
  state: TaskStateName;
  /** The task has a `task.claimed` event. A fact of the event log, not of the state: QUEUED after request-changes is claimed. */
  claimed: boolean;
  version: number;
  storedHash: string;
  currentHash: string;
  storedGate: string;
  currentGate: string;
  /** `assessTrust` of the CURRENT ticket (trust.ts). Not used before the claim: intake itself refuses an untrusted ticket. */
  trusted: boolean;
};

const UNCLAIMED_STATES: readonly TaskStateName[] = ["INTAKE", "NEEDS_CLARIFICATION", "QUEUED"];

/** Spec 3 and 4.2 rows "ticket updated" and "ticket edited"; both are the event `ticket-edited` of the state table, told apart by `everClaimed`. */
export function decideTicketEdit(i: DecideEditInput): EditDecision {
  if (!Number.isInteger(i.version) || i.version < 1) throw new IntakeError("INVALID_INPUT", "the task version is not a positive integer");
  if (TERMINAL_STATES.includes(i.state)) return { action: "none" };
  const textChanged = i.storedHash !== i.currentHash;
  if (!i.claimed) {
    if (!UNCLAIMED_STATES.includes(i.state)) throw new IntakeError("INVALID_INPUT", "a task that was never claimed cannot be in this state");
    // A change of the gate's labels also re-runs the gate: labels are not in the hash, so without this the allow label would never be seen.
    if (!textChanged && i.storedGate === i.currentGate) return { action: "none" };
    return { action: "reintake", event: "ticket-edited", everClaimed: false, to: "INTAKE", version: i.version };
  }
  if (!textChanged) return { action: "none" };
  if (i.state === "MERGED" || i.state === "LEARNING") return { action: "signal", reason: "edited-after-merge" };
  if (!i.trusted) return { action: "signal", reason: "untrusted-edit" };
  return { action: "cancel-and-reintake", event: "ticket-edited", everClaimed: true, to: "CANCELLED", nextVersion: i.version + 1 };
}
