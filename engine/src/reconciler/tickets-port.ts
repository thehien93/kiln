import { readTicketSnapshot } from "../intake/index.ts";
import { MAX_COMMENT_CHARS } from "../tracker/index.ts";
import type { TrackerAdapter } from "../tracker/index.ts";
import { cleanForPerson } from "./clean.ts";
import type { TicketRead, TicketsPort } from "./types.ts";

/** Room that the marker line and the cut marker need inside one comment. Bytes, so that a text of four-byte characters still fits `MAX_COMMENT_CHARS`. */
const COMMENT_TEXT_BYTES = MAX_COMMENT_CHARS - 200;

/** The ticket changed during every attempt of the snapshot: nothing is known this tick (read again next tick), and nothing is said to anyone. */
export class TicketUnsettledError extends Error {
  constructor() {
    super("the ticket changed during every read of its history: no state change, no comment");
    this.name = "TicketUnsettledError";
  }
}

/**
 * `TicketsPort` over the tracker adapter and the snapshot of #151 (#168). Thin on purpose: `editTrusted` and `closeTrusted`
 * come from `readTicketSnapshot` and are never computed here, and every failure (a 404, a timeout, a partial page, an unsettled
 * read) is a throw, which the duties read as "unknown", never as "gone" or "trusted".
 */
export function githubTicketsPort(opts: { adapter: TrackerAdapter; redact: (text: string) => string }): TicketsPort {
  return {
    async read(ref): Promise<TicketRead> {
      const s = await readTicketSnapshot(opts.adapter, ref);
      if (!s.settled) throw new TicketUnsettledError();
      return { ticket: s.ticket, closure: s.closure, editTrusted: s.editTrusted, closeTrusted: s.closeTrusted };
    },
    async commentOnce(ref, marker, text) {
      // The adapter looks for the marker among the comments of the engine's own account only, and posts when it finds none.
      const r = await opts.adapter.commentOnce(ref, marker, cleanForPerson(text, opts.redact, COMMENT_TEXT_BYTES));
      return { posted: r.posted };
    },
  };
}
