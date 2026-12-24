import { contentHash, decideTicketClosed, decideTicketEdit, gateFingerprint, parseTicket } from "../intake/index.ts";
import type { TaskStateName } from "../intake/index.ts";
import type { Task } from "../store/index.ts";
import { T_NOTED, T_TICKET_SEEN } from "./events.ts";
import { markerOf } from "./ids.ts";
import { noted, ticketRefOf } from "./facts.ts";
import type { TaskFacts } from "./facts.ts";
import type { PrPhase } from "./pr-duty.ts";
import { emit, step } from "./step.ts";
import type { ReconcilerDeps, Signal, TickReport, TicketRead } from "./types.ts";

/** One comment and one signal per key, ever. The marker is written after both: a crash between repeats them once (at least once). */
export async function noteOnce(d: ReconcilerDeps, task: Task, facts: TaskFacts, key: string, text: string, signal: Signal): Promise<void> {
  if (noted(facts.events, key)) return;
  await d.signal(signal);
  await d.tickets.commentOnce(ticketRefOf(task), markerOf("note", task.id, key), text);
  d.store.appendEvent({ taskId: task.id, type: T_NOTED, payload: { key } });
}

const UNTRUSTED_EDIT = "Kiln saw this ticket change, but not by someone with write access, so the run goes on unchanged. A person with write access can confirm the new text.";
const UNTRUSTED_CLOSE = "Kiln saw this ticket closed, but not by someone with write access, so the run goes on. A person with write access can close it, or cancel the task.";
const AFTER_MERGE = "This ticket was edited after its code was merged. Kiln changes nothing: open a new ticket for more work.";

async function closed(d: ReconcilerDeps, task: Task, facts: TaskFacts, read: TicketRead, prMerged: boolean, report: TickReport): Promise<boolean> {
  const decision = decideTicketClosed({
    state: task.status as TaskStateName, ticketUrl: read.ticket.url, closure: read.closure, engineClosures: facts.engineClosures, taskPrMerged: prMerged, closeTrusted: read.closeTrusted,
  });
  if (decision.action === "ignore" && decision.reason === "untrusted-closer" && !read.closure.open) {
    await noteOnce(d, task, facts, `close-untrusted:${read.closure.closedAt}`, UNTRUSTED_CLOSE, { kind: "ticket-closed-untrusted", taskId: task.id });
    return false;
  }
  if (decision.action !== "cancel") return false;
  const r = step(d.store, task, decision.event, { limits: d.limits, redact: d.redact, facts }, decision.reason);
  if (r.kind === "applied") report.applied.push({ taskId: task.id, event: decision.event, to: r.task.status });
  else emit(d, report, { taskId: task.id, phase: "ticket", code: r.kind === "stale" ? "stale" : r.code, detail: decision.event });
  return r.kind === "applied";
}

async function edited(d: ReconcilerDeps, task: Task, facts: TaskFacts, read: TicketRead, report: TickReport): Promise<boolean> {
  const parsed = parseTicket(read.ticket);
  const hash = contentHash(parsed);
  const gate = gateFingerprint(read.ticket, d.risk, read.editTrusted);
  if (facts.seen === undefined) {
    // First sight: the baseline. An edit made before this tick is not seen (the window is named in the PR).
    d.store.appendEvent({ taskId: task.id, type: T_TICKET_SEEN, payload: { hash, gate } });
    return false;
  }
  const decision = decideTicketEdit({
    state: task.status as TaskStateName, claimed: facts.everClaimed, version: task.version,
    storedHash: facts.seen.hash, currentHash: hash, storedGate: facts.seen.gate, currentGate: gate, trusted: read.editTrusted,
  });
  if (decision.action === "none") return false;
  if (decision.action === "signal") {
    if (decision.reason === "untrusted-edit") await noteOnce(d, task, facts, `edit-untrusted:${hash}`, UNTRUSTED_EDIT, { kind: "ticket-edited-untrusted", taskId: task.id });
    else await noteOnce(d, task, facts, `edit-after-merge:${hash}`, AFTER_MERGE, { kind: "ticket-edited-after-merge", taskId: task.id });
    return false;
  }
  const r = step(d.store, task, decision.event, { limits: d.limits, redact: d.redact, facts });
  if (r.kind !== "applied") {
    emit(d, report, { taskId: task.id, phase: "ticket", code: r.kind === "stale" ? "stale" : r.code, detail: decision.event });
    return false;
  }
  report.applied.push({ taskId: task.id, event: decision.event, to: r.task.status });
  // An unclaimed edit stays in this version: it is read again. After a claim this version ends and the next one is made from the ticket (version duty).
  if (decision.action === "reintake") d.store.appendEvent({ taskId: task.id, type: T_TICKET_SEEN, payload: { hash, gate } });
  return true;
}

/**
 * Ticket duties of one task (spec 3 and 4.2): closed, edited. Needs positive evidence: a failed read is reported and
 * nothing changes. A task with a PR whose state is unknown this tick is left alone (a "Closes #N" merge would look like a cancel).
 */
export async function ticketPhase(d: ReconcilerDeps, task: Task, facts: TaskFacts, pr: PrPhase, report: TickReport): Promise<boolean> {
  if (pr.kind === "unknown" && facts.prNumbers.length > 0) return false;
  let read: TicketRead;
  try {
    read = await d.tickets.read(ticketRefOf(task));
  } catch (e) {
    emit(d, report, { taskId: task.id, phase: "ticket", code: "unknown-evidence", detail: e instanceof Error ? e.name : "error" });
    return false;
  }
  if (!read.closure.open) return closed(d, task, facts, read, pr.kind === "ok" && pr.prMerged, report);
  return edited(d, task, facts, read, report);
}
