import { readTicketSnapshot } from "../intake/index.ts";
import { MAX_COMMENT_CHARS, TrackerError } from "../tracker/index.ts";
import type { TrackerAdapter } from "../tracker/index.ts";
import { readCommentIntent, recordCommentIntent, replaceCommentIntent } from "../store/index.ts";
import type { Store } from "../store/index.ts";
import { cleanForPerson } from "./clean.ts";
import type { NoticeInput } from "./notify.ts";
import type { TicketRead, TicketsPort } from "./types.ts";

/** Room that the marker line and the cut marker need inside one comment. Bytes, so that a text of four-byte characters still fits `MAX_COMMENT_CHARS`. */
const COMMENT_TEXT_BYTES = MAX_COMMENT_CHARS - 200;
/** GitHub's time has whole seconds only: the search starts this much before the intent. */
export const INTENT_MARGIN_MS = 10_000;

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
  /** The engine's clock, used only to refuse a GitHub time that is not plausible. */
  clock: () => Date;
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
      const intent = await intentOf(opts, ref, marker);
      const since = intent.since;
      // One process at a time searches and posts for a marker: the lock `comment:<project>:<marker>` in SQLite (a held lock throws
      // LOCK_HELD, which is "unknown": the caller tries again next tick, and by then the first one has posted).
      const lock = opts.store.acquireTaskLock(`comment:${opts.project}:${marker}`);
      try {
        const r = await opts.adapter.commentOnce(ref, marker, cleanForPerson(text, opts.redact, COMMENT_TEXT_BYTES), since === undefined ? {} : { since });
        // The search above covered every page it may read; only now is the row that lay in the future replaced by GitHub's time.
        if (intent.replace !== undefined) replaceCommentIntent(opts.store, opts.project, marker, intent.replace.old, intent.replace.fresh);
        return { posted: r.posted };
      } catch (e) {
        if (!(e instanceof TrackerError && e.code === "TRUNCATED")) throw e;
        opts.notice({ kind: "comment-undecided", key: `comment-undecided:${marker}`, text: `Kiln could not tell whether it already commented on ticket ${ref}: more comments than it can read came after it meant to. It posted nothing. A person should look at the ticket.` });
        return { posted: false };
      } finally {
        opts.store.releaseTaskLock(lock);
      }
    },
  };
}

/**
 * The time to search from, stored before anything is posted. Without a stored one it is read from GitHub's `Date` header; when
 * GitHub gives none that can be used, a person is told, nothing is posted and the call throws, so the duty tries again later.
 */
/** GitHub's time is believed only when it is this close to the engine's clock: a broken proxy can send any well-formed date. */
export const MAX_CLOCK_SKEW_MS = 2 * 24 * 60 * 60_000;

function plausible(opts: GithubTicketsPortOptions, at: string): boolean {
  return Math.abs(Date.parse(at) - opts.clock().getTime()) <= MAX_CLOCK_SKEW_MS;
}

/** A stored time may be old (the engine can be down for days) but cannot lie in the future. */
function inFuture(opts: GithubTicketsPortOptions, at: string): boolean {
  return Date.parse(at) - opts.clock().getTime() > MAX_CLOCK_SKEW_MS;
}

function noServerTime(opts: GithubTicketsPortOptions, ref: string, marker: string, why: string): TrackerError {
  opts.notice({ kind: "comment-no-server-time", key: `comment-no-server-time:${marker}`, text: `${why} for ticket ${ref}, so Kiln cannot tell its own comments from older ones. It posted nothing and will try again.` });
  return new TrackerError("BAD_ANSWER", "no plausible GitHub time");
}

interface Intent { since: string | undefined; replace?: { old: string; fresh: string } }

async function freshTime(opts: GithubTicketsPortOptions, ref: string, marker: string): Promise<string> {
  let now: string;
  try {
    now = await opts.adapter.serverTime(ref);
  } catch (e) {
    if (e instanceof TrackerError && e.code === "BAD_ANSWER") throw noServerTime(opts, ref, marker, "GitHub gave no usable Date header");
    throw e;
  }
  if (!plausible(opts, now)) throw noServerTime(opts, ref, marker, "The Date header of GitHub is far from the engine's clock");
  return now;
}

/**
 * Where to search from, decided before anything is posted. An old stored time is used as it is. A stored time in the future is
 * damaged: it may have hidden a comment of the engine, so the next good header replaces it, but only after every page the
 * adapter may read was searched (no `since`); when that cannot be decided the notice is raised and the row stays.
 */
async function intentOf(opts: GithubTicketsPortOptions, ref: string, marker: string): Promise<Intent> {
  const have = readCommentIntent(opts.store, opts.project, marker);
  const margin = (at: string) => new Date(Date.parse(at) - INTENT_MARGIN_MS).toISOString();
  if (have === undefined) return { since: margin(recordCommentIntent(opts.store, opts.project, marker, await freshTime(opts, ref, marker))) };
  if (!inFuture(opts, have)) return { since: margin(have) };
  return { since: undefined, replace: { old: have, fresh: await freshTime(opts, ref, marker) } };
}
