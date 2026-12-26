import { createHash } from "node:crypto";
import { PrError } from "./errors.ts";

/** A person's request for changes, taken in: `{ key, headSha, reviews: TakenReview[] }`. Written before the reply and before the move. */
export const REVIEW_TAKEN_EVENT = "review.taken";
/** Where the scan of the review list stopped, so that a long list is read over several ticks: `{ g, pending, lagged }`. */
export const REVIEW_SCAN_EVENT = "review.scan";
/** The detail of the `changes-requested` transition: the batch it took in. The batch counts as taken only with this transition after it. */
export const REVIEW_DETAIL_PREFIX = "review ";

export const MAX_PAGE_NUMBER = 100_000;
/** The newest this many pages of comments are searched for a marker. */
export const COMMENT_PAGE_BOUND = 20;
export const REVIEWS_PER_PAGE = 100;

/** A review as GitHub lists it, checked: nothing here is trusted yet. */
export type GhReview = {
  id: number;
  /** `user.login`; null for a deleted account. */
  login: string | null;
  /** A bot or an app account: never counts. */
  bot: boolean;
  state: string;
  body: string;
  submittedAt: string | null;
  /** `author_association`: only the ORDER in which permissions are asked, never a decision. */
  association: string;
};

/** A line comment of one review, checked and not yet cleaned. */
export type GhReviewComment = { id: number; login: string | null; path: string; line: number | null; body: string };

const bad = (what: string): PrError => new PrError("BAD_ANSWER", `GitHub answer: ${what}`);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]|\[bot\]){0,99}$/;

function login(v: unknown, what: string): { login: string | null; bot: boolean } {
  if (v === null || v === undefined) return { login: null, bot: false };
  if (!isObj(v)) throw bad(`${what} is not an object`);
  const name = v["login"];
  if (typeof name !== "string" || !LOGIN.test(name)) throw bad(`${what}.login is not a login`);
  return { login: name, bot: v["type"] === "Bot" || name.endsWith("[bot]") };
}

/** One page of `GET /pulls/{n}/reviews`. A shape that is not exactly known is BAD_ANSWER: no review is guessed. */
export function parseReviews(raw: unknown): GhReview[] {
  if (!Array.isArray(raw) || raw.length > REVIEWS_PER_PAGE) throw bad("reviews is not a page");
  return raw.map((r): GhReview => {
    if (!isObj(r)) throw bad("a review is not an object");
    const id = r["id"];
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw bad("a review has no id");
    if (typeof r["state"] !== "string" || r["state"].length > 40) throw bad("a review has no state");
    const body = r["body"] === null || r["body"] === undefined ? "" : r["body"];
    if (typeof body !== "string" || body.length > 200_000) throw bad("a review body is not text");
    const at = r["submitted_at"];
    if (at !== undefined && at !== null && (typeof at !== "string" || at.length > 40)) throw bad("a review has a bad time");
    return { id, ...login(r["user"], "review.user"), state: r["state"], body, submittedAt: typeof at === "string" ? at : null, association: typeof r["author_association"] === "string" ? r["author_association"].slice(0, 40) : "" };
  });
}

/** One page of `GET /pulls/{n}/reviews/{id}/comments`. */
export function parseReviewComments(raw: unknown): GhReviewComment[] {
  if (!Array.isArray(raw) || raw.length > REVIEWS_PER_PAGE) throw bad("review comments is not a page");
  return raw.map((c): GhReviewComment => {
    if (!isObj(c)) throw bad("a review comment is not an object");
    const id = c["id"];
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw bad("a review comment has no id");
    if (typeof c["path"] !== "string" || c["path"].length > 1000) throw bad("a review comment has no path");
    const line = c["line"] ?? c["original_line"] ?? null;
    if (line !== null && (typeof line !== "number" || !Number.isSafeInteger(line) || line < 0)) throw bad("a review comment has a bad line");
    if (typeof c["body"] !== "string" || c["body"].length > 200_000) throw bad("a review comment body is not text");
    return { id, login: login(c["user"], "comment.user").login, path: c["path"], line, body: c["body"] };
  });
}

export const byOrder = (a: { id: number; submittedAt: string | null }, b: { id: number; submittedAt: string | null }): number => (a.submittedAt ?? "").localeCompare(b.submittedAt ?? "") || a.id - b.id;

const CLOSE = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/**
 * The order in which permissions are asked when there is a cap: people GitHub calls OWNER, MEMBER or COLLABORATOR first; then people never
 * asked before; then the rest. Inside a group the newest first on one tick and the oldest first on the next, so that a flood of new
 * reviews cannot keep an old one waiting for good, and an old flood cannot hide a new one. The association is only this order: whether
 * somebody counts is decided by the permission request alone.
 */
export function askOrder(rs: readonly GhReview[], o: { asked: ReadonlySet<string>; newestFirst: boolean }): GhReview[] {
  const rank = (r: GhReview): number => (CLOSE.has(r.association) ? 0 : o.asked.has((r.login ?? "").toLowerCase()) ? 2 : 1);
  return [...rs].sort((a, b) => rank(a) - rank(b) || (o.newestFirst ? byOrder(b, a) : byOrder(a, b)));
}

/** One key for a set of review ids: the marker of the reply and the name of the batch. */
export const reviewKey = (ids: readonly number[]): string => createHash("sha256").update([...ids].sort((a, b) => a - b).join(",")).digest("hex").slice(0, 24);

/** A review that was taken in, as stored: every text cleaned and cut when it was written. */
export type TakenReview = { id: number; login: string; submittedAt: string | null; body: string; comments: { path: string; line: number | null; text: string }[] };
export type TakenBatch = { key: string; headSha: string; reviews: TakenReview[] };

/** The number of the last page in a `Link` header (`rel="last"`); `page` when the header is absent or says nothing. Never trusts a number that is not a sane page. */
export function lastPageOf(link: string | undefined, page: number): number {
  if (link === undefined) return page;
  for (const part of link.split(",")) {
    if (!/;\s*rel="last"/.test(part)) continue;
    const m = /[?&]page=(\d{1,6})(?:[&>]|$)/.exec(part);
    const n = m === null ? NaN : Number(m[1]);
    if (Number.isSafeInteger(n) && n >= 1 && n <= MAX_PAGE_NUMBER) return Math.max(n, page);
  }
  return page;
}
