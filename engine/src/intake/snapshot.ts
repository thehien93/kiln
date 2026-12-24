import { assessTrust } from "./trust.ts";
import type { TrackerAdapter, TicketClosure, TrackerTicket } from "../tracker/types.ts";

/** What the Reconciler reads of a ticket in one call. A throw means "unknown", never "gone" and never "trusted". */
export type TicketSnapshot = {
  ticket: TrackerTicket;
  closure: TicketClosure;
  /** The current text was written, or labelled ready after its last change, by a person with write access (trust.ts). */
  editTrusted: boolean;
  /** The ticket is closed and the closer is a person with write access now. False for an open ticket. */
  closeTrusted: boolean;
};

export async function readTicketSnapshot(adapter: TrackerAdapter, ref: string): Promise<TicketSnapshot> {
  const ticket = await adapter.get(ref);
  const closure = await adapter.closure(ref);
  const editTrusted = (await assessTrust(adapter, ref)).trusted;
  const closer = closure.open ? null : closure.closedBy;
  const closeTrusted = closer !== null && closer.person && (await adapter.canWrite(closer.login));
  return { ticket, closure, editTrusted, closeTrusted };
}
