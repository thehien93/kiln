import { MAX_NOTICE_TEXT_BYTES, recordNotice } from "../store/index.ts";
import type { NoticeKind, Store } from "../store/index.ts";
import { cleanForPerson } from "./clean.ts";
import type { Quarantined, Signal } from "./types.ts";

export type NoticeInput = { kind: NoticeKind; key: string; taskId?: string; text: string };

export interface HumanNotifier {
  /** Writes (once per key) a notice that `kiln status` shows. A throw means it was not written: the caller keeps its own marker for later. */
  notice(n: NoticeInput): void;
  /** `SlotDuty.notifyHuman`. */
  notifyHuman(q: Quarantined): void;
  /** `ReconcilerDeps.signal`. */
  signal(s: Signal): void;
}

const MAX_LEFTOVER = 5;

/**
 * The notification of a person (#168). A notice is a row keyed by what it is about, written before the duty records that it
 * told anyone, so a crash in between repeats the call and the repeat only counts. Every text goes through `cleanForPerson`.
 * A duty that calls this every tick (a comment that cannot be posted) therefore fills nothing.
 */
export function humanNotifier(opts: { store: Store; project: string; redact: (t: string) => string }): HumanNotifier {
  const clean = (t: string, max = MAX_NOTICE_TEXT_BYTES): string => cleanForPerson(t, opts.redact, max);
  const notice = (n: NoticeInput): void => {
    // The key identifies the notice, so it is cleaned like the text; a cleaned key that changed is a different, still stable, key.
    recordNotice(opts.store, { project: opts.project, kind: n.kind, key: clean(n.key, 200), ...(n.taskId === undefined ? {} : { taskId: clean(n.taskId, 200) }), text: clean(n.text) });
  };
  return {
    notice,
    notifyHuman(q) {
      const left = q.leftover.slice(0, MAX_LEFTOVER).map((l) => clean(l, 100)).join(", ");
      const more = q.leftover.length > MAX_LEFTOVER ? ` and ${q.leftover.length - MAX_LEFTOVER} more` : "";
      notice({
        kind: "quarantine", key: `quarantine:${q.slotId}:${q.at}`, ...(q.taskId === null ? {} : { taskId: q.taskId }),
        text: `Slot ${clean(q.slotId, 100)} could not be removed and is quarantined (${clean(q.error, 300)}). Left over: ${left === "" ? "nothing listed" : left}${more}.`,
      });
    },
    signal: (s) => notice(describeSignal(s)),
  };
}

function describeSignal(s: Signal): NoticeInput {
  switch (s.kind) {
    case "deps-unsatisfiable": return { kind: s.kind, key: `${s.kind}:${s.taskId}:${s.dep}`, taskId: s.taskId, text: `Task ${s.taskId} depends on ${s.dep}, which is gone or reverted.` };
    case "ticket-edited-untrusted": return { kind: s.kind, key: `${s.kind}:${s.taskId}`, taskId: s.taskId, text: `The ticket of ${s.taskId} was edited by someone without write access. The run goes on unchanged.` };
    case "ticket-closed-untrusted": return { kind: s.kind, key: `${s.kind}:${s.taskId}`, taskId: s.taskId, text: `The ticket of ${s.taskId} was closed by someone without write access. The run goes on.` };
    case "ticket-edited-after-merge": return { kind: s.kind, key: `${s.kind}:${s.taskId}`, taskId: s.taskId, text: `The ticket of ${s.taskId} was edited after its code was merged. Nothing changes.` };
    case "revert": return { kind: s.kind, key: `${s.kind}:${s.taskId}:${s.sha}`, taskId: s.taskId, text: `The merge ${s.sha} of ${s.taskId} was reverted on the base branch.` };
    case "revert-unmatched": return { kind: s.kind, key: `${s.kind}:${s.target}`, text: `A revert on the base branch names ${s.target}, which no recorded merge matches. Look with: kiln reverts` };
    case "revert-cap": return { kind: s.kind, key: s.kind, text: `The list of unmatched reverts is full; tasks with dependencies wait. Run: ${s.command}` };
    case "ac-mismatch": return { kind: s.kind, key: `${s.kind}:${s.taskId}:${s.sha}`, taskId: s.taskId, text: `The merge ${s.sha} of ${s.taskId} does not carry the change that was verified. A person has to confirm it before it counts for the tasks that depend on it.` };
  }
}
