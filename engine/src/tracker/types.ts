/** A ticket as the engine sees it, whichever tracker it came from. Everything in it is untrusted text. */
export type TrackerTicket = {
  /** The tracker's own id of the ticket inside the project, for GitHub the issue number as text. */
  ref: string;
  /** Canonical and globally unique: also the `ticket` key of the `ticket.closed_by_engine` event and `source.url` of the task. */
  url: string;
  title: string;
  body: string;
  labels: readonly string[];
  open: boolean;
  /** Why the ticket was closed; null for an open ticket or when the tracker did not say. Any value but `completed` is not a completion. */
  stateReason: string | null;
  /** The tracker's own time of the last close, exactly as the tracker wrote it; null while open. */
  closedAt: string | null;
  updatedAt: string;
};

export type ListReadyResult = {
  tickets: readonly TrackerTicket[];
  /** True when the page bound was reached with more tickets possibly left: the next tick sees the rest. Never silent. */
  truncated: boolean;
};

/** Where a ticket stands for the people who read the tracker. `done` closes it as completed. */
export type TicketPhase = "claimed" | "review" | "blocked" | "needs-clarification" | "done";

/** `ticket.closed_by_engine` payload (frozen contract): the engine's own record of a close it made. */
export type EngineClosure = { ticket: string; at: string };

export type TransitionReceipt = {
  phase: TicketPhase;
  /** Set only when THIS call closed the ticket. A ticket that was already closed gives none: that close is not ours. */
  engineClosure?: EngineClosure;
  /** True when the phase was `done` and the ticket was already closed, by anyone, before the call. */
  alreadyClosed?: boolean;
};

export type CommentReceipt = { id: number; at: string };

/** What a closed ticket tells us about its close. The actor is not evidence of the ENGINE's close (spec 7.2); `closedBy` only serves `closeTrusted`. */
export type TicketClosure =
  | { open: true }
  | {
      open: false;
      closedAt: string;
      stateReason: string | null;
      /** The latest `closed` event of the ticket carries a commit: the close came from a "Closes #N" in a merged PR or a commit. */
      viaCommit: boolean;
      /** Who closed it, as GitHub says. Never used to tell the engine's close (that is the engine's record); used to ask whether the closer may cancel work. */
      closedBy: Actor | null;
    };

/** Who did something. `person` is true only for a user account: a bot, an app, a template or a missing account is not a person. */
export type Actor = { login: string; person: boolean };

/** A change of the title or the body (the creation counts as one). */
export type Change = { at: string; by: Actor | null };

/** The latest time and actor that set a ready label, and still stands: null when the label is not set, or the history is silent. */
export type Approval = { label: string; at: string; by: Actor | null } | null;

export type TicketProvenance = {
  /** Never empty: the creation, the last edit of the body, every rename of the title. */
  changes: readonly Change[];
  /** One entry for each ready label, in the order of the settings. */
  approvals: readonly Approval[];
};

/** `since`: an ISO time. Only comments changed at or after it are searched for the marker, so a flood of older comments cannot hide or silence it. */
export type CommentOnceOptions = { since?: string };

export type CommentOnceReceipt = CommentReceipt & { posted: boolean };

/** A comment on a ticket as GitHub lists it. `person` is true only for a user account (a bot, an app and a deleted account are not). The body is untrusted text. */
export type TrackerComment = { id: number; login: string | null; person: boolean; body: string };

/** The comments of a ticket in the order GitHub lists them (oldest first). `truncated`: the page bound was reached with more left; the caller must say so. */
export type ListCommentsResult = { comments: readonly TrackerComment[]; truncated: boolean };

export interface TrackerAdapter {
  readonly kind: string;
  listReady(): Promise<ListReadyResult>;
  get(ref: string): Promise<TrackerTicket>;
  transition(ref: string, to: TicketPhase): Promise<TransitionReceipt>;
  comment(ref: string, text: string): Promise<CommentReceipt>;
  /** Tells the ticket about the PR in a comment. Never edits the body: that would change the content hash (spec 3). */
  linkPr(ref: string, prUrl: string): Promise<CommentReceipt>;
  closure(ref: string): Promise<TicketClosure>;
  /** Who wrote the current text and who set the ready label (spec 7.1 G4 and the owner's rule for public repositories). */
  provenance(ref: string): Promise<TicketProvenance>;
  /** True only when the account has write access or more on the repository now. An unknown account is false; an API failure throws. */
  canWrite(login: string): Promise<boolean>;
  /**
   * Posts `text` unless a comment of the engine's own login that carries `marker` exists already, so a crash between
   * the post and the record never posts twice. Comments of other accounts never count: a stranger cannot plant the marker.
   */
  commentOnce(ref: string, marker: string, text: string, opts?: CommentOnceOptions): Promise<CommentOnceReceipt>;
  /** Up to a bound of comments of the ticket, oldest first, each checked against the shape GitHub documents. */
  listComments(ref: string): Promise<ListCommentsResult>;
  /** The time GitHub says it is (ISO, from the `Date` header of a real answer). Throws BAD_ANSWER without a usable header: the caller must not fall back to its own clock. */
  serverTime(ref: string): Promise<string>;
}

export type TrackerErrorCode =
  | "INVALID_CONFIG"
  | "INVALID_REQUEST"
  | "NOT_FOUND"
  | "UPSTREAM"
  | "UNEXPECTED_STATUS"
  | "BAD_ANSWER"
  | "TRUNCATED";

/** policy: a request the engine must not make. config: a person fixes the setup or the ticket's address. infra: retry later. */
export type TrackerErrorClass = "policy" | "config" | "infra";

/** Every code is classified here, by name. The Record type fails typecheck for a code left out; tracker.test.ts compares it with the union. */
export const TRACKER_ERROR_CLASS: Readonly<Record<TrackerErrorCode, TrackerErrorClass>> = Object.freeze({
  INVALID_CONFIG: "config",
  INVALID_REQUEST: "policy",
  NOT_FOUND: "config",
  UPSTREAM: "infra",
  UNEXPECTED_STATUS: "infra",
  BAD_ANSWER: "infra",
  TRUNCATED: "infra",
});

/** The only error this module throws. Messages are fixed text: no answer body, no header, no token. */
export class TrackerError extends Error {
  readonly code: TrackerErrorCode;
  /** The HTTP status GitHub answered with, when there was one: callers tell a refusal for one ticket from an outage by it. */
  readonly status: number | undefined;
  constructor(code: TrackerErrorCode, message: string, status?: number) {
    super(message);
    this.name = "TrackerError";
    this.code = code;
    this.status = status;
  }
  get errorClass(): TrackerErrorClass {
    return TRACKER_ERROR_CLASS[this.code];
  }
}
