import assert from "node:assert/strict";
import { test } from "node:test";
import { createGithubIssuesAdapter } from "./github-issues.ts";
import { COMMENT_PAGE_BOUND } from "./provenance.ts";
import { OK, fakeApi, issueJson, linkTo, options } from "./test-fixtures.ts";
import type { Call } from "./test-fixtures.ts";
import { TrackerError } from "./types.ts";

// Strangers on a public repo can write any number of comments and make any number of events (mentions, references, subscriptions) on a
// ticket. These tests serve 3000 of each from a fake that pages like GitHub (100 per page, a `Link` header with rel="last") and count the requests.
const MARK = "<!-- kiln:intake abc123 -->";
const ME = "kiln-app[bot]";
const COMMENTS = 3000;
const stranger = (n: number) => ({ id: n + 1, body: `spam ${n}`, user: { login: `user${n % 50}` } });
const mine = (n: number) => ({ id: n + 1, body: `${MARK}\nhello`, user: { login: ME } });
const pageOf = <T>(all: readonly T[], path: string): T[] => {
  const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
  return all.slice((page - 1) * 100, page * 100);
};
const base = (path: string): string => path.split("?")[0]!;

/** A ticket with 3000 comments, the engine's marker at index `at` (or none), and a log of every request. */
function commentsFake(at: number | undefined) {
  const list = Array.from({ length: COMMENTS }, (_, n) => (n === at ? mine(n) : stranger(n)));
  return fakeApi((c: Call) => {
    if (c.method === "POST") return OK({ id: 99_999, created_at: "2026-12-05T08:30:01Z" }, 201);
    return OK(pageOf(list, c.path), 200, linkTo(base(c.path), Math.ceil(list.length / 100)));
  });
}
const gets = (log: Call[]): number => log.filter((c) => c.method === "GET").length;
const posts = (log: Call[]): number => log.filter((c) => c.method === "POST").length;
const once = (f: ReturnType<typeof fakeApi>) => createGithubIssuesAdapter(options(f.api)).commentOnce("42", MARK, "hello");

test("3000 comments of strangers, the engine's marker LAST: found on the last page, two requests, nothing posted", async () => {
  const f = commentsFake(COMMENTS - 1);
  const r = await once(f);
  assert.equal(r.posted, false);
  assert.equal(r.id, COMMENTS);
  assert.equal(gets(f.log), 2, "the first page (it tells the last) and the last page");
  assert.equal(posts(f.log), 0);
});

test("3000 comments, the marker in the MIDDLE (page 16 of 30): found by reading back from the newest, nothing posted", async () => {
  const f = commentsFake(1500);
  assert.equal((await once(f)).posted, false);
  assert.equal(gets(f.log), 1 + 15, "the first page, then pages 30 down to 16");
  assert.equal(posts(f.log), 0);
});

test(`3000 comments, the marker FIRST (page 1): beyond ${COMMENT_PAGE_BOUND} requests the comment is written again and the call answers: twice in the worst case, never refused`, async () => {
  const f = commentsFake(0);
  const r = await once(f);
  assert.equal(r.posted, true);
  assert.equal(gets(f.log), COMMENT_PAGE_BOUND, "the search is bounded");
  assert.equal(posts(f.log), 1);
  assert.equal(r.id, 99_999);
});

test("3000 comments and no marker at all: one post, the search bounded; a ticket of 50 comments costs one request", async () => {
  const f = commentsFake(undefined);
  assert.equal((await once(f)).posted, true);
  assert.equal(gets(f.log), COMMENT_PAGE_BOUND);
  const small = fakeApi((c) => (c.method === "POST" ? OK({ id: 7, created_at: "2026-12-05T08:30:01Z" }, 201) : OK(Array.from({ length: 50 }, (_, n) => stranger(n)))));
  assert.equal((await once(small)).posted, true);
  assert.equal(gets(small.log), 1);
});

test("a stranger's copy of the marker in the newest comments does not count, the engine's older one behind it does", async () => {
  const list = Array.from({ length: 450 }, (_, n) => (n === 100 ? mine(n) : n > 400 ? { id: n + 1, body: MARK, user: { login: "mallory" } } : stranger(n)));
  const f = fakeApi((c) => (c.method === "POST" ? OK({ id: 5, created_at: "x" }, 201) : OK(pageOf(list, c.path), 200, linkTo(base(c.path), 5))));
  assert.equal((await once(f)).posted, false);
  assert.equal(posts(f.log), 0);
});

// ---- closure

const FOREIGN = ["mentioned", "subscribed", "referenced", "cross-referenced", "commented"];
const foreign = (n: number) => ({ event: FOREIGN[n % FOREIGN.length], created_at: "2026-12-02T10:00:00Z", actor: { login: `user${n % 50}`, type: "User" } });
const closedIssue = issueJson({ state: "closed", state_reason: "completed", closed_at: "2026-12-05T08:30:01Z" });
function closureFake(at: number) {
  const events = Array.from({ length: 3000 }, (_, n) => (n === at ? { event: "closed", created_at: "2026-12-05T08:30:01Z", commit_id: "abc" } : foreign(n)));
  return fakeApi((c: Call) => (c.path.includes("/events") ? OK(pageOf(events, c.path), 200, linkTo(base(c.path), 30)) : OK(closedIssue)));
}
const closure = (f: ReturnType<typeof fakeApi>) => createGithubIssuesAdapter(options(f.api)).closure("42");

test("a ticket with 3000 events: the close is found from the newest page (last, and page 26 of 30), and one beyond the page bound is unknown, never 'a person closed it'", async () => {
  const last = closureFake(2999);
  assert.equal(((await closure(last)) as { viaCommit: boolean }).viaCommit, true);
  assert.equal(last.log.filter((c) => c.path.includes("/events")).length, 2);
  assert.equal(((await closure(closureFake(2500))) as { viaCommit: boolean }).viaCommit, true);
  await assert.rejects(closure(closureFake(1500)), (e: unknown) => e instanceof TrackerError && e.code === "TRUNCATED");
  await assert.rejects(closure(closureFake(0)), (e: unknown) => e instanceof TrackerError && e.code === "TRUNCATED");
});

test("a stranger's copy of the marker and no comment of the engine: the engine posts (its own login is checked, in a short list and in a long one)", async () => {
  const copy = (n: number) => ({ id: n + 1, body: `${MARK}\nhello`, user: { login: "mallory" } });
  const short = fakeApi((c) => (c.method === "POST" ? OK({ id: 5, created_at: "x" }, 201) : OK([copy(0), stranger(1)])));
  assert.equal((await once(short)).posted, true);
  const list = Array.from({ length: 450 }, (_, n) => (n % 7 === 0 ? copy(n) : stranger(n)));
  const long = fakeApi((c) => (c.method === "POST" ? OK({ id: 5, created_at: "x" }, 201) : OK(pageOf(list, c.path), 200, linkTo(base(c.path), 5))));
  assert.equal((await once(long)).posted, true);
  assert.equal(posts(long.log), 1);
  const nullUser = fakeApi((c) => (c.method === "POST" ? OK({ id: 5, created_at: "x" }, 201) : OK([{ id: 1, body: MARK, user: null }])));
  assert.equal((await once(nullUser)).posted, true, "a deleted account is not the engine");
});
