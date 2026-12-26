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

// ---- events

const FOREIGN = ["mentioned", "subscribed", "referenced", "cross-referenced", "commented"];
const foreign = (n: number) => ({ event: FOREIGN[n % FOREIGN.length], created_at: "2026-12-02T10:00:00Z", actor: { login: `user${n % 50}`, type: "User" } });
const labeled = { event: "labeled", created_at: "2026-12-03T10:00:00Z", actor: { login: "dave", type: "User" }, label: { name: "kiln:ready" } };
const graph = { data: { repository: { issue: { createdAt: "2026-12-01T10:00:00Z", lastEditedAt: null, author: { login: "alice", __typename: "User" }, editor: null } } } };
const node = (type: string, at: string, who: string, label?: string) => ({ __typename: type, createdAt: at, actor: { login: who, __typename: "User" }, ...(label === undefined ? {} : { label: { name: label } }) });
const isTimeline = (c: Call): boolean => c.method === "POST" && c.path === "/graphql" && String((c.body as { query: string }).query).includes("timelineItems");

/** 3000 events (the label event at `at`) by REST in pages, and the deciding ones alone from the GraphQL timeline (newest page first, by cursor). */
function eventsFake(at: number, deciding: unknown[] = [node("LabeledEvent", "2026-12-03T10:00:00Z", "dave", "kiln:ready")]) {
  const events = Array.from({ length: 3000 }, (_, n) => (n === at ? labeled : foreign(n)));
  return fakeApi((c: Call) => {
    if (isTimeline(c)) {
      const before = (c.body as { variables: { before: string | null } }).variables.before;
      const end = before === null ? deciding.length : Number(before);
      const start = Math.max(0, end - 100);
      return OK({ data: { repository: { issue: { timelineItems: { pageInfo: { hasPreviousPage: start > 0, startCursor: String(start) }, nodes: deciding.slice(start, end) } } } } });
    }
    if (c.path === "/graphql") return OK(graph);
    if (c.path.includes("/events")) return OK(pageOf(events, c.path), 200, linkTo(base(c.path), 30));
    return OK({});
  });
}
const prov = (f: ReturnType<typeof fakeApi>) => createGithubIssuesAdapter(options(f.api)).provenance("42");

for (const [where, at] of [["first", 0], ["in the middle", 1500], ["last", 2999]] as const) {
  test(`3000 events of strangers, the approving label ${where}: the history is read from the filtered list, three requests, the approval is there`, async () => {
    const f = eventsFake(at);
    const p = await prov(f);
    assert.deepEqual(p.approvals, [{ label: "kiln:ready", at: "2026-12-03T10:00:00Z", by: { login: "dave", person: true } }]);
    assert.equal(f.log.length, 3, "the issue query, the first events page (it tells the list is long), the filtered timeline");
    assert.equal(f.log.filter((c) => c.path.includes("/events")).length, 1, "REST pages are not spent on the foreign events");
  });
}

test("the filtered list stops reading when the newest event of every ready label and the newest rename are in hand", async () => {
  const deciding = [
    ...Array.from({ length: 450 }, (_, n) => node("RenamedTitleEvent", `2026-11-0${1 + (n % 9)}T10:00:00Z`, "carol")),
    node("LabeledEvent", "2026-12-03T10:00:00Z", "dave", "kiln:ready"), node("RenamedTitleEvent", "2026-12-02T10:00:00Z", "carol"),
  ];
  const f = eventsFake(0, deciding);
  const p = await prov(f);
  assert.equal(p.approvals[0]?.by?.login, "dave");
  assert.equal(f.log.filter(isTimeline).length, 1, "ONE timeline page: nothing older can change the answer");
  assert.equal(p.changes.at(-1)?.at, "2026-12-02T10:00:00Z", "the newest rename is the last change");
});

test("a removed label is no approval in the filtered list either, and a bot is no person", async () => {
  const f = eventsFake(0, [node("LabeledEvent", "2026-12-03T10:00:00Z", "dave", "kiln:ready"), node("UnlabeledEvent", "2026-12-03T11:00:00Z", "dave", "kiln:ready")]);
  assert.equal((await prov(f)).approvals[0], null);
  const bot = eventsFake(0, [{ ...node("LabeledEvent", "2026-12-03T10:00:00Z", "x[bot]", "kiln:ready"), actor: { login: "x[bot]", __typename: "Bot" } }]);
  assert.equal((await prov(bot)).approvals[0]?.by?.person, false);
});

test("more deciding events than the page bound is TRUNCATED, which the caller reads as 'not trusted'; GraphQL errors are BAD_ANSWER", async () => {
  const many = Array.from({ length: 1200 }, (_, n) => node("RenamedTitleEvent", "2026-11-01T10:00:00Z", `carol${n}`));
  await assert.rejects(prov(eventsFake(0, many)), (e: unknown) => e instanceof TrackerError && e.code === "TRUNCATED");
  const err = fakeApi((c) => (isTimeline(c) ? OK({ data: null, errors: [{ message: "x" }] }) : c.path === "/graphql" ? OK(graph) : OK(pageOf(Array.from({ length: 3000 }, (_, n) => foreign(n)), c.path), 200, linkTo(base(c.path), 30))));
  await assert.rejects(prov(err), (e: unknown) => e instanceof TrackerError && e.code === "BAD_ANSWER");
});

test("a ticket whose events fit the page bound is read exactly as before: REST pages, and a label set through an app is no person", async () => {
  const f = fakeApi((c) => (c.path === "/graphql" ? OK(graph) : OK([{ ...labeled, performed_via_github_app: { id: 1 } }])));
  const p = await prov(f);
  assert.equal(p.approvals[0]?.by?.person, false);
  assert.equal(f.log.filter(isTimeline).length, 0);
});

// ---- closure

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

test("the timeline query asks only for the three kinds that decide, newest first, 100 at a time: a stranger's mention is never read", async () => {
  const f = eventsFake(0);
  await prov(f);
  const q = String((f.log.find(isTimeline)?.body as { query: string }).query);
  assert.match(q, /itemTypes:\[LABELED_EVENT,UNLABELED_EVENT,RENAMED_TITLE_EVENT\]/);
  assert.match(q, /timelineItems\(last:100,before:\$before/);
});
