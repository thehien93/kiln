import type { GithubResponse } from "./github.ts";

/** The highest page number believed from a `Link` header: GitHub never serves more, and a number past it is a lie of a proxy. */
export const MAX_PAGE_NUMBER = 100_000;

/**
 * The number of the last page in a `Link` header (`rel="last"`); `page` when the header is absent or says nothing. Never trusts a
 * number that is not a sane page. (GitHub docs, "Using pagination in the REST API": `rel="last"` is absent when it cannot be calculated.)
 */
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

export type ScanResult<T> = {
  /** What `find` returned for the newest page that had it. */
  found: T | undefined;
  /** True when every page of the list was looked at: nothing was left unread. False when the scan stopped at the bound or at a find. */
  exhausted: boolean;
  /** Pages asked for. */
  requests: number;
};

/**
 * Reads a REST list that GitHub gives oldest first (the comments and the events of an issue have no sort order to ask for) from its
 * NEWEST page back, and stops at the first page where `find` answers (`find` looks at one page and answers for its newest match). The
 * first request learns the last page from the `Link` header, so a list of one page costs one request. A list that outside people can
 * fill has its newest part read first, where the engine's own entries are, and at most `bound` pages (the first request counts).
 * Beyond that `exhausted` is false and the caller decides: a comment of the engine is written again (a second one is harmless, a task
 * stopped for good is not), a close that cannot be found is unknown.
 * When page 1 is full and the header does not say where the list ends (GitHub leaves out `rel="last"` when it cannot calculate it), the
 * list is walked forward instead, oldest first, with the last match winning: slower, never wrong.
 */
export async function scanNewestFirst<T, I>(
  read: (page: number) => Promise<{ items: readonly I[]; link: GithubResponse["link"] }>,
  find: (items: readonly I[]) => T | undefined,
  bound: number,
  perPage: number,
): Promise<ScanResult<T>> {
  const first = await read(1);
  const last = lastPageOf(first.link, 1);
  if (last <= 1 && first.items.length < perPage) return { found: find(first.items), exhausted: true, requests: 1 };
  if (last <= 1) return await walkForward(read, find, first.items, bound, perPage);
  let requests = 1;
  for (let page = last; page >= 1 && requests < bound; page--) {
    const res = await read(page);
    requests++;
    const hit = find(res.items);
    if (hit !== undefined) return { found: hit, exhausted: false, requests };
    if (page === 1) return { found: undefined, exhausted: true, requests };
  }
  return { found: undefined, exhausted: false, requests };
}

async function walkForward<T, I>(
  read: (page: number) => Promise<{ items: readonly I[]; link: GithubResponse["link"] }>,
  find: (items: readonly I[]) => T | undefined,
  firstItems: readonly I[],
  bound: number,
  perPage: number,
): Promise<ScanResult<T>> {
  let found = find(firstItems);
  for (let page = 2; page <= bound; page++) {
    const res = await read(page);
    found = find(res.items) ?? found;
    if (res.items.length < perPage) return { found, exhausted: true, requests: page };
  }
  return { found, exhausted: false, requests: bound };
}
