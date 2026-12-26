import { PrError } from "../pr/index.ts";
import { taskBranch } from "../git/index.ts";
import type { Task } from "../store/index.ts";
import { intakeTaskId, markerOf } from "./ids.ts";
import { T_PR_CLOSED_BY_ENGINE, T_PR_CLOSE_REQUESTED, T_TICKET_SEEN, T_VERSION_CREATED } from "./events.ts";
import { hasMarker, ticketRefOf } from "./facts.ts";
import type { TaskFacts } from "./facts.ts";
import type { TickShared } from "./pr-duty.ts";
import { contentHash, gateFingerprint, parseTicket } from "../intake/index.ts";
import { emit } from "./step.ts";
import type { ReconcilerDeps, TickReport } from "./types.ts";

const cancelledByEdit = (task: Task, facts: TaskFacts): boolean => task.status === "CANCELLED" && facts.lastTransitionEvent === "ticket-edited";
const nextOf = (task: Task, shared: TickShared): Task | undefined => shared.tasks.find((t) => t.id === intakeTaskId(task.id, task.version + 1));

/**
 * Version duty (spec 3): a task cancelled by an edit gets its next version in INTAKE (so the readiness gate runs), from
 * the branch of this one. Level-triggered from "CANCELLED by ticket-edited and no newer row", so a crash right after the
 * cancel is repaired by the next tick. createVersion writes the row and its events in one transaction.
 */
export async function versionDuty(d: ReconcilerDeps, task: Task, facts: TaskFacts, shared: TickShared, report: TickReport): Promise<boolean> {
  if (!cancelledByEdit(task, facts) || nextOf(task, shared) !== undefined) return false;
  try {
    const read = await d.tickets.read(ticketRefOf(task));
    if (!read.editTrusted || !read.closure.open) {
      emit(d, report, { taskId: task.id, phase: "version", code: "waiting", detail: "the ticket is closed or its current text is not trusted" });
      return false;
    }
    const hash = contentHash(parseTicket(read.ticket));
    const gate = gateFingerprint(read.ticket, d.risk, read.editTrusted);
    const id = intakeTaskId(task.id, task.version + 1);
    const created = { supersedes: task.id, fromBranch: taskBranch(task.id), branch: taskBranch(id), hash, gate };
    d.store.createVersion({
      id, project: d.project, maxRuns: d.maxRuns, version: task.version + 1, ticketHash: hash,
      events: [{ type: T_VERSION_CREATED, payload: created }, { type: T_TICKET_SEEN, payload: { hash, gate } }],
    });
    report.applied.push({ taskId: id, event: "version-created", to: "INTAKE" });
    return true;
  } catch (e) {
    emit(d, report, { taskId: task.id, phase: "version", code: "unknown-evidence", detail: e instanceof Error ? e.name : "error" });
    return false;
  }
}

/** The task was cancelled by a person's `kiln abandon`, not by the ticket: the newest transition into CANCELLED says so. */
const abandoned = (facts: TaskFacts): boolean => {
  const last = facts.events.filter((e) => e.type === "task.transition" && (e.payload as { to?: unknown } | null)?.to === "CANCELLED").at(-1);
  return (last?.payload as { event?: unknown } | undefined)?.event === "abandon";
};

/**
 * Closing duty (spec 4.2): the PR of a cancelled task is closed at EVERY tick until GitHub says it is closed, whatever
 * happens to its next version or to the trust of the ticket (the two duties do not wait for each other). The comment goes
 * through commentOnce (GitHub is asked first), then close, then the marker. A person who reopens the PR afterwards is not fought.
 */
export async function closePrDuty(d: ReconcilerDeps, task: Task, facts: TaskFacts, shared: TickShared, report: TickReport): Promise<boolean> {
  if (task.status !== "CANCELLED" || !facts.everClaimed) return false;
  const branch = taskBranch(task.id);
  try {
    const open = (await d.prs.listByBranch(branch)).find((p) => p.state === "open" && !p.merged);
    if (open === undefined || hasMarker(facts.events, T_PR_CLOSED_BY_ENGINE, "number", open.number)) return false;
    const owned = d.prs.own(open, branch);
    const mark = (type: string): void => void d.store.appendEvent({ taskId: task.id, type, payload: { number: open.number } });
    if (!hasMarker(facts.events, T_PR_CLOSE_REQUESTED, "number", open.number)) mark(T_PR_CLOSE_REQUESTED);
    const next = nextOf(task, shared);
    await d.prs.commentOnce(owned, markerOf("pr-close", task.id, String(open.number)), next === undefined ? (abandoned(facts) ? "Kiln closed this pull request because a person abandoned the task (kiln abandon). The branch stays." : "Kiln closed this pull request because the task was cancelled.") : `Kiln closed this pull request: the ticket changed and the work continues as ${next.id}. Do not merge this one.`);
    await d.prs.close(owned);
    mark(T_PR_CLOSED_BY_ENGINE);
    report.applied.push({ taskId: task.id, event: "pr-closed-by-engine", to: task.status });
    return true;
  } catch (e) {
    emit(d, report, { taskId: task.id, phase: "close-pr", code: e instanceof PrError ? e.code : "unknown-evidence", detail: e instanceof Error ? e.name : "error" });
    return false;
  }
}
