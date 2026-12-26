import { lastBlock, lastBlockSeq } from "../state/index.ts";
import { blockHelp } from "../resume/text.ts";
import { cleanText } from "../state/clean.ts";
import type { Task } from "../store/index.ts";
import { T_NOTED } from "./events.ts";
import { noted, ticketRefOf } from "./facts.ts";
import type { TaskFacts } from "./facts.ts";
import { markerOf } from "./ids.ts";
import { emit } from "./step.ts";
import type { ReconcilerDeps, TickReport } from "./types.ts";

/** The key (and so the marker) of the comment about one block: the sequence number of the event that entered BLOCKED. Resume reads the comment by it. */
export const blockedKey = (seq: number): string => `blocked:${seq}`;
export const blockedMarker = (taskId: string, seq: number): string => markerOf("note", taskId, blockedKey(seq));

/**
 * A person must be able to find out that a task is blocked, why, and what to type (issue #210, criterion 6; spec 4.2: the person answers by comment).
 * One comment per block on the ticket of the task, written by `commentOnce` (GitHub is asked first, so a crash after the post repeats nothing) and
 * recorded after it. The text is the engine's own words; the reason and class are codes of the state machine, cleaned anyway.
 */
export async function blockedDuty(d: ReconcilerDeps, task: Task, facts: TaskFacts, report: TickReport): Promise<void> {
  if (task.status !== "BLOCKED") return;
  const seq = lastBlockSeq(facts.events);
  if (seq === undefined || noted(facts.events, blockedKey(seq))) return;
  const entry = facts.events.find((e) => e.seq === seq);
  const cls = (entry?.payload as { failure_class?: unknown } | null)?.failure_class;
  const reason = lastBlock(facts.events).blockedReason ?? "unknown";
  try {
    await d.tickets.read(ticketRefOf(task)); // positive evidence that the ticket can be read, like every other duty that writes to it
    const text = blockHelp(task.id, cleanText(reason, d.redact, 80), typeof cls === "string" ? cleanText(cls, d.redact, 40) : undefined).join("\n\n");
    await d.tickets.commentOnce(ticketRefOf(task), blockedMarker(task.id, seq), text);
    d.store.appendEvent({ taskId: task.id, type: T_NOTED, payload: { key: blockedKey(seq) } });
  } catch (e) {
    emit(d, report, { taskId: task.id, phase: "ticket", code: "unknown-evidence", detail: e instanceof Error ? e.name : "error" });
  }
}
