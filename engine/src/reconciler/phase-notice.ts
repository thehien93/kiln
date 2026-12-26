import type { Task } from "../store/index.ts";
import { T_PHASE_NOTICED, T_TICKET_PHASE } from "./events.ts";
import { emit } from "./step.ts";
import type { ReconcilerDeps, TickReport } from "./types.ts";

const MAX_LISTED = 20;
const checked = new WeakSet<object>();

/**
 * Migration 9 gave the tasks that were merged before the phase duty existed the marker `done`, so the engine would not close
 * their tickets one by one. Nobody asked the tracker whether those tickets are closed, so this says it once, from the store and
 * with no request: the list of those tasks, whose tickets a person closes by hand if they are still open. It looks at the first
 * tick of a process only, and writes `ticket.phase_noticed` on each listed task, so a restart does not say it again.
 */
export function preUpgradeNotice(d: ReconcilerDeps, tasks: readonly Task[], report: TickReport): void {
  if (checked.has(d)) return;
  checked.add(d);
  const listed: string[] = [];
  for (const t of tasks) {
    if (t.status !== "MERGED" && t.status !== "LEARNING" && t.status !== "DONE") continue;
    const events = d.store.listEvents(t.id);
    const migrated = events.some((e) => e.type === T_TICKET_PHASE && (e.payload as { migrated?: unknown } | null)?.migrated === true);
    if (migrated && !events.some((e) => e.type === T_PHASE_NOTICED)) listed.push(t.id);
  }
  if (listed.length === 0) return;
  const shown = listed.slice(0, MAX_LISTED).join(", ");
  const more = listed.length > MAX_LISTED ? ` and ${listed.length - MAX_LISTED} more` : "";
  emit(d, report, {
    taskId: null,
    phase: "phase",
    code: "ticket-phase-before-upgrade",
    detail: `${listed.length} task(s) were merged before the engine kept the phase of tickets; their tickets are not touched and may still be open: ${shown}${more}`,
  });
  for (const id of listed) d.store.appendEvent({ taskId: id, type: T_PHASE_NOTICED, payload: {} });
}
