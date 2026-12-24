import { textFingerprint } from "./hash.ts";
import { assessTrust } from "./trust.ts";
import type { TrustVerdict } from "./trust.ts";
import type { TicketProvenance, TrackerAdapter, TicketClosure, TrackerTicket } from "../tracker/types.ts";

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

/** Everything that a trust verdict rests on, as one comparable string: the whole history (every change with its time and author, so also their number, and the label events that count) and each permission answer. */
type Evidence = { verdict: TrustVerdict; key: string };

async function gatherEvidence(adapter: TrackerAdapter, ref: string): Promise<Evidence> {
  let provenance: TicketProvenance | null = null;
  const permissions = new Map<string, boolean>();
  const verdict = await assessTrust(
    {
      provenance: async (r) => (provenance = await adapter.provenance(r)),
      canWrite: async (login) => {
        const answer = await adapter.canWrite(login);
        permissions.set(login.toLowerCase(), answer);
        return answer;
      },
    },
    ref,
  );
  return { verdict, key: JSON.stringify({ provenance, permissions: [...permissions.entries()].sort(), verdict }) };
}

/**
 * Why the order is provenance, TEXT, provenance and not text, provenance, text: a ticket can go A (stranger), B (writer),
 * A (stranger again). Reading the text first and the history later sees the history of B but the text A, and a
 * check of the text alone (A equals A) cannot tell. Reading the history on both sides of the text and requiring
 * the two to be equal in full proves that no change of title or body, no label event and no permission change happened
 * around the read: an edit back to A adds a change, so the second history differs. What is returned is the text read in
 * between, and the verdict is the one of the first history, which the second one confirmed. At most 3 attempts.
 */
async function readSettled(adapter: TrackerAdapter, ref: string): Promise<{ ticket: TrackerTicket; trusted: boolean; settled: boolean }> {
  let ticket: TrackerTicket | null = null;
  for (let attempt = 0; attempt < MAX_SNAPSHOT_ATTEMPTS; attempt++) {
    const first = await gatherEvidence(adapter, ref);
    ticket = await adapter.get(ref);
    const second = await gatherEvidence(adapter, ref);
    if (first.key === second.key) return { ticket, trusted: first.verdict.trusted, settled: true };
  }
  if (ticket === null) throw new Error("unreachable: no attempt was made");
  return { ticket, trusted: false, settled: false };
}

export async function readTicketSnapshot(adapter: TrackerAdapter, ref: string): Promise<TicketSnapshot> {
  const { ticket, trusted, settled } = await readSettled(adapter, ref);
  const closure = await adapter.closure(ref);
  const closer = closure.open ? null : closure.closedBy;
  const closeTrusted = closer !== null && closer.person && (await adapter.canWrite(closer.login));
  return { ticket, closure, editTrusted: trusted, closeTrusted, textFingerprint: textFingerprint(ticket), settled };
}
