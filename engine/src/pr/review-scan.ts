import type { GhReview } from "./reviews.ts";
import { REVIEWS_PER_PAGE, byOrder } from "./reviews.ts";

// Reading the reviews of a PR whose list a stranger can make as long as they like (a COMMENTED review costs nothing).
// GitHub lists oldest first and says where the last page is. The scan keeps ONE number per PR, `g`: the pages 1..g are final (full) and were
// processed in order, which leaves `pending`, the people whose newest decisive review there is a request for changes. A tick reads page g+1
// first (one request when the list is short or the engine is caught up), then at most PAGES_PER_TICK pages of the backlog, oldest first,
// and, when the part that is still unread is larger than the tail the tick can read, the newest FAST_PAGES pages (the "fast lane"): so a
// maintainer's request at the end of a 2100 review list is seen at once, and the backlog is worked off in ceil(pages / PAGES_PER_TICK) ticks.

export const PAGES_PER_TICK = 3;
export const FAST_PAGES = 2;
export const MAX_PENDING = 100;

/** A request for changes that was seen on a page the scan has left behind. Only what is needed to ask for it again; the text is read again when it is taken in. */
export type Pending = { id: number; login: string; association: string; submittedAt: string | null };
export type ScanState = { g: number; pending: Pending[]; lagged: boolean };
export const EMPTY_SCAN: ScanState = { g: 0, pending: [], lagged: false };

const DECISIVE = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);
const CLOSE = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** Per person (lower case) the newest decisive review of these; the engine's own accounts, bots and deleted accounts never count. */
export function newestDecisive(reviews: readonly GhReview[], engineLogins: readonly string[]): Map<string, GhReview> {
  const mine = new Set(engineLogins.map((l) => l.toLowerCase()));
  const newest = new Map<string, GhReview>();
  for (const r of [...reviews].sort(byOrder)) {
    if (r.login === null || r.bot || mine.has(r.login.toLowerCase()) || !DECISIVE.has(r.state)) continue;
    newest.set(r.login.toLowerCase(), r);
  }
  return newest;
}

/** The people who were pending, moved on by the reviews of one page in order: a newer decisive review of the same person replaces or removes the old one. */
export function advancePending(pending: readonly Pending[], page: readonly GhReview[], engineLogins: readonly string[]): Pending[] {
  const map = new Map(pending.map((p) => [p.login.toLowerCase(), p]));
  for (const [login, r] of newestDecisive(page, engineLogins)) {
    if (r.state === "CHANGES_REQUESTED" && r.login !== null) map.set(login, { id: r.id, login: r.login, association: r.association, submittedAt: r.submittedAt });
    else map.delete(login);
  }
  const all = [...map.values()];
  if (all.length <= MAX_PENDING) return all;
  // Over the bound (somebody has many accounts): the close people stay, then the newest.
  return all.sort((a, b) => Number(CLOSE.has(b.association)) - Number(CLOSE.has(a.association)) || byOrder(b, a)).slice(0, MAX_PENDING);
}

export type ScanResult = {
  state: ScanState;
  /** Requests for changes read in this tick, newest per person, from the pages of the tail or the fast lane. */
  fresh: GhReview[];
  /** People pending from pages left behind. Empty while a part of the list is unread, because a later review of theirs may be in it. */
  pending: Pending[];
  /** Part of the list is still unread (the backlog is worked off over the next ticks). */
  backlog: boolean;
};

export type PageReader = (page: number) => Promise<{ reviews: GhReview[]; last: number }>;

/** One tick of the scan. `read` is called for page g+1 first. */
export async function scanReviews(state: ScanState, read: PageReader, engineLogins: readonly string[]): Promise<ScanResult> {
  const cache = new Map<number, GhReview[]>();
  const get = async (p: number): Promise<{ reviews: GhReview[]; last: number }> => {
    const got = await read(p);
    cache.set(p, got.reviews);
    return got;
  };
  let g = state.g;
  let pending = state.pending;
  const first = await get(g + 1);
  const last = first.last;
  if (g > 0 && first.reviews.length === 0) {
    // Page g+1 is empty although g full pages were processed: the list became shorter than the position (reviews deleted, or the list is not the one the position was made for). Start again; the next tick reads it from the beginning.
    return { state: EMPTY_SCAN, fresh: [], pending: [], backlog: true };
  }
  for (let n = 0; n < PAGES_PER_TICK && g + 1 < last; n++) {
    const page = cache.get(g + 1) ?? (await get(g + 1)).reviews;
    if (page.length < REVIEWS_PER_PAGE) break; // a page that is not full is not final
    pending = advancePending(pending, page, engineLogins);
    g++;
  }
  const tailFrom = g + 1;
  const backlog = last - tailFrom + 1 > FAST_PAGES;
  const from = backlog ? last - FAST_PAGES + 1 : tailFrom;
  const seen: GhReview[] = [];
  for (let p = from; p <= last; p++) seen.push(...(cache.get(p) ?? (await get(p)).reviews));
  const fresh = [...newestDecisive(seen, engineLogins).values()].filter((r) => r.state === "CHANGES_REQUESTED");
  const inTail = new Set(newestDecisive(seen, engineLogins).keys());
  const acting = backlog ? [] : pending.filter((p) => !inTail.has(p.login.toLowerCase()));
  return { state: { g, pending, lagged: state.lagged || backlog }, fresh, pending: acting, backlog };
}
