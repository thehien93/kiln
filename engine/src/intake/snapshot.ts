import { textFingerprint } from "./hash.ts";
import { assessTrust } from "./trust.ts";
import type { TrackerAdapter, TicketClosure, TrackerTicket } from "../tracker/types.ts";

/** Reads of the ticket around one provenance read, at most. Then the snapshot is "unsettled" and the caller tries again at the next tick. */
export const MAX_SNAPSHOT_ATTEMPTS = 3;

/** What the Reconciler reads of a ticket in one call. A throw means "unknown", never "gone" and never "trusted". */
export type TicketSnapshot = {
  /** The text that was trusted, or the last one read when it never held still. Use this one and no other read: intake checks it against `textFingerprint`. */
  ticket: TrackerTicket;
  closure: TicketClosure;
  /** The current text was written, or labelled ready after its last change, by a person with write access (trust.ts). Always false when not settled. */
  editTrusted: boolean;
  /** The ticket is closed and the closer is a person with write access now. False for an open ticket. */
  closeTrusted: boolean;
  /** `textFingerprint(ticket)`: pass it to `intakeTicket`, which refuses any other text. */
  textFingerprint: string;
  /** False when the ticket changed during every attempt: no state change, no comment, read again at the next tick. */
  settled: boolean;
};

/**
 * The trust verdict is about the version of the text that the provenance describes, so the ticket is read before AND after the
 * provenance and trusted only if both reads have the same title, body and labels. A writer's edit between the reads can
 * otherwise make a stranger's text look written by a writer.
 */
async function readSettled(adapter: TrackerAdapter, ref: string): Promise<{ ticket: TrackerTicket; trusted: boolean; settled: boolean }> {
  let last: TrackerTicket | null = null;
  for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
    const before = await adapter.get(ref);
    const verdict = await assessTrust(adapter, ref);
    const after = await adapter.get(ref);
    last = after;
    if (textFingerprint(before) === textFingerprint(after)) return { ticket: before, trusted: verdict.trusted, settled: true };
  }
  if (last === null) throw new Error("unreachable: no attempt was made");
  return { ticket: last, trusted: false, settled: false };
}

export async function readTicketSnapshot(adapter: TrackerAdapter, ref: string): Promise<TicketSnapshot> {
  const { ticket, trusted, settled } = await readSettled(adapter, ref);
  const closure = await adapter.closure(ref);
  const closer = closure.open ? null : closure.closedBy;
  const closeTrusted = closer !== null && closer.person && (await adapter.canWrite(closer.login));
  return { ticket, closure, editTrusted: trusted, closeTrusted, textFingerprint: textFingerprint(ticket), settled };
}
