import { readTicketSnapshot } from "../intake/index.ts";
import { MAX_COMMENT_CHARS, TrackerError } from "../tracker/index.ts";
import type { TrackerAdapter } from "../tracker/index.ts";
import { recordCommentIntent } from "../store/index.ts";
import type { Store } from "../store/index.ts";
import { cleanForPerson } from "./clean.ts";
import type { NoticeInput } from "./notify.ts";
import type { TicketRead, TicketsPort } from "./types.ts";

/** Room that the marker line and the cut marker need inside one comment. Bytes, so that a text of four-byte characters still fits `MAX_COMMENT_CHARS`. */
const COMMENT_TEXT_BYTES = MAX_COMMENT_CHARS - 200;
/** The engine's clock and GitHub's differ: the search starts this much before the intent. */
export const INTENT_MARGIN_MS = 5 * 60_000;

/** The ticket changed during every attempt of the snapshot: nothing is known this tick (read again next tick), and nothing is said to anyone. */
export class TicketUnsettledError extends Error {
  constructor() {
    super("the ticket changed during every read of its history: no state change, no comment");
    this.name = "TicketUnsettledError";
  }
}

export interface GithubTicketsPortOptions {
  adapter: TrackerAdapter;
  redact: (text: string) => string;
  store: Store;
  project: string;
  /** Tells a person (once per key). */
  notice: (n: NoticeInput) => void;
}

/**
 * `TicketsPort` over the tracker adapter and the snapshot of #151 (#168). Thin on purpose: `editTrusted` and `closeTrusted`
 * come from `readTicketSnapshot` and are never computed here, and every failure (a 404, a timeout, a partial page, an unsettled
 * read) is a throw, which the duties read as "unknown", never as "gone" or "trusted".
 *
 * `commentOnce` writes the intent (marker and time) to SQLite first, then looks only for the engine's own comments since that
 * time (minus a margin for the clocks): a flood of older comments by strangers cannot hide the marker or exhaust the search.
 * When even that window is more than the search can read, the engine cannot rule out that its comment is there. It then posts
 * nothing (never twice), a person gets one notice, and the call answers `posted: false` so the other duties go on.
 */
export function githubTicketsPort(opts: GithubTicketsPortOptions): TicketsPort {
  return {
    async read(ref): Promise<TicketRead> {
      const s = await readTicketSnapshot(opts.adapter, ref);
      if (!s.settled) throw new TicketUnsettledError();
      return { ticket: s.ticket, closure: s.closure, editTrusted: s.editTrusted, closeTrusted: s.closeTrusted };
    },
    async commentOnce(ref, marker, text) {
      const at = recordCommentIntent(opts.store, opts.project, marker);
      const since = new Date(Date.parse(at) - INTENT_MARGIN_MS).toISOString();
      try {
        const r = await opts.adapter.commentOnce(ref, marker, cleanForPerson(text, opts.redact, COMMENT_TEXT_BYTES), { since });
        return { posted: r.posted };
      } catch (e) {
        if (!(e instanceof TrackerError && e.code === "TRUNCATED")) throw e;
        opts.notice({ kind: "comment-undecided", key: `comment-undecided:${marker}`, text: `Kiln could not tell whether it already commented on ticket ${ref}: more comments than it can read came after it meant to. It posted nothing. A person should look at the ticket.` });
        return { posted: false };
      }
    },
  };
}
