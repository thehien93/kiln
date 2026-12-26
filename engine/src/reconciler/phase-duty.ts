import type { Task } from "../store/index.ts";
import { T_CLOSED_BY_ENGINE, T_TICKET_PHASE } from "./events.ts";
import { baseOf, ticketRefOf } from "./facts.ts";
import type { TaskFacts } from "./facts.ts";
import { emit } from "./step.ts";
import type { ReconcilerDeps, TickReport } from "./types.ts";

export type WantedPhase = "claimed" | "review" | "blocked" | "done";

/**
 * The phase the ticket shows for a task in this state (spec 4.1 `tracker.states`): claimed while it runs and after a resume or a
 * request for changes sent it back, review from PR_OPEN on, blocked at BLOCKED, done from the merge on. Nothing for a task that
 * is not claimed yet and for the ends that are no merge (CANCELLED, REVERTED): a cancel never closes or reopens a ticket.
 */
export function wantedPhase(status: string, everClaimed: boolean): WantedPhase | undefined {
  switch (status) {
    case "PREPARING": case "RUNNING": case "VERIFYING": case "EVALUATING": return "claimed";
    case "QUEUED": return everClaimed ? "claimed" : undefined;
    case "PR_OPEN": case "AWAIT_HUMAN": case "MERGE_QUEUED": return "review";
    case "BLOCKED": return "blocked";
    case "MERGED": case "LEARNING": case "DONE": return "done";
    default: return undefined;
  }
}

const versionOf = (id: string): number => Number(/@v(\d+)$/.exec(id)?.[1] ?? 1);

/** The phase last written, from the markers. */
function lastWritten(facts: TaskFacts): string | undefined {
  for (let i = facts.events.length - 1; i >= 0; i--) {
    const e = facts.events[i]!;
    if (e.type === T_TICKET_PHASE) return (e.payload as { phase?: string }).phase;
  }
  return undefined;
}

/**
 * Whether the tracker answered the last write. A tracker that is down is reported once when it goes down and once when it is back,
 * not once per task and tick (those findings would push the older events of the engine out of its log); while it is down the
 * rest of the tick writes nothing, so a dead tracker costs one request per tick, not one per task.
 */
const down = new WeakMap<object, boolean>();
/** The ticks in which a write already failed: the rest of that tick writes nothing. */
const failedThisTick = new WeakSet<TickReport>();

/**
 * The duty that brings the ticket to the phase of its task: once per CHANGE of phase, never per tick, and never against a person.
 * What it compares is the phase it wrote last (its own marker, written after the tracker call), not the labels on the ticket:
 * a person who removes or adds a label by hand changes nothing until the task moves to another phase. A failed write leaves no
 * marker, so the next tick tries again. At the merge it closes the ticket and records `ticket.closed_by_engine` from the receipt.
 * Only the newest version of a ticket's task writes; it never stops a task and never changes a task's state.
 */
export async function phaseDuty(d: ReconcilerDeps, task: Task, facts: TaskFacts, all: readonly Task[], report: TickReport): Promise<void> {
  const want = wantedPhase(task.status, facts.everClaimed);
  if (want === undefined || lastWritten(facts) === want) return;
  if (all.some((t) => baseOf(t.id) === baseOf(task.id) && versionOf(t.id) > versionOf(task.id))) return;
  if (failedThisTick.has(report)) return;
  const ref = ticketRefOf(task);
  try {
    if (want === "done") {
      const { engineClosure } = await d.phases.finish(ref);
      if (engineClosure !== undefined && !facts.engineClosures.some((c) => c.ticket === engineClosure.ticket && c.at === engineClosure.at)) {
        d.store.appendEvent({ taskId: task.id, type: T_CLOSED_BY_ENGINE, payload: engineClosure });
      }
    } else {
      await d.phases.move(ref, want);
    }
  } catch (e) {
    failedThisTick.add(report);
    if (down.get(d) !== true) emit(d, report, { taskId: task.id, phase: "phase", code: "tracker-down", detail: `${want}: ${e instanceof Error ? e.name : "error"}` });
    down.set(d, true);
    return;
  }
  if (down.get(d) === true) {
    down.set(d, false);
    emit(d, report, { taskId: task.id, phase: "phase", code: "tracker-up", detail: "the tracker answers again" });
  }
  d.store.appendEvent({ taskId: task.id, type: T_TICKET_PHASE, payload: { phase: want } });
}
