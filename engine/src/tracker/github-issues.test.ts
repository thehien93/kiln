import assert from "node:assert/strict";
import { test } from "node:test";
import { GithubError } from "../doctor/github.ts";
import { createGithubIssuesAdapter } from "./github-issues.ts";
import { OK, fakeApi, issueJson, options, upstreamDown } from "./test-fixtures.ts";
import type { Call } from "./test-fixtures.ts";
import { TRACKER_ERROR_CLASS, TrackerError } from "./types.ts";
import type { TrackerErrorCode } from "./types.ts";
import { readFileSync } from "node:fs";

const rejects = async (p: Promise<unknown>, code: TrackerErrorCode): Promise<TrackerError> => {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof TrackerError, `expected a TrackerError, got ${String(e)}`);
    assert.equal(e.code, code);
    return e;
  }
  throw new Error(`expected ${code}, but the call resolved`);
};

test("get validates GitHub's answer, turns a null body into text and normalizes line ends", async () => {
  const { api, log } = fakeApi(() => OK(issueJson({ body: "a\r\nb\rc", labels: [{ name: "x" }, { name: "kiln:ready" }] })));
  const t = await createGithubIssuesAdapter(options(api)).get("42");
  assert.deepEqual(log, [{ method: "GET", path: "/repos/acme/site/issues/42" }]);
  assert.equal(t.body, "a\nb\nc");
  assert.deepEqual(t.labels, ["x", "kiln:ready"]);
  assert.equal(t.ref, "42");
  assert.equal(t.url, "https://github.com/acme/site/issues/42");
  const empty = fakeApi(() => OK(issueJson({ body: null })));
  assert.equal((await createGithubIssuesAdapter(options(empty.api)).get("42")).body, "");
});

test("every answer is checked: each shape that breaks GitHub's documented limits is BAD_ANSWER", async () => {
  const bad: Record<string, unknown>[] = [
    { title: "t".repeat(257) },
    { body: "b".repeat(65_537) },
    { state: "merged" },
    { number: "42" },
    { html_url: "http://github.com/acme/site/issues/42" },
    { labels: [{ name: "n".repeat(51) }] },
    { labels: Array.from({ length: 101 }, (_, i) => ({ name: `l${i}` })) },
    { labels: "kiln:ready" },
    { updated_at: undefined },
  ];
  for (const over of bad) {
    const { api } = fakeApi(() => OK(issueJson(over)));
    await rejects(createGithubIssuesAdapter(options(api)).get("42"), "BAD_ANSWER");
  }
  // The limits themselves pass: exactly 256, 65536 and 50 characters, counted in characters not bytes.
  const edge = fakeApi(() => OK(issueJson({ title: "é".repeat(256), body: "😀".repeat(65_536), labels: [{ name: "n".repeat(50) }] })));
  assert.equal((await createGithubIssuesAdapter(options(edge.api)).get("42")).title.length, 256);
});

test("status codes and transport failures are classified, never read as an empty ticket", async () => {
  const cases: [number | Error, TrackerErrorCode][] = [
    [404, "NOT_FOUND"], [410, "NOT_FOUND"], [401, "UNEXPECTED_STATUS"], [403, "UNEXPECTED_STATUS"], [429, "UNEXPECTED_STATUS"],
    [500, "UNEXPECTED_STATUS"], [301, "UNEXPECTED_STATUS"], [upstreamDown(), "UPSTREAM"], [new GithubError("TOO_LARGE", "x"), "UPSTREAM"], [new Error("boom"), "UPSTREAM"],
  ];
  for (const [what, code] of cases) {
    const { api } = fakeApi(() => (typeof what === "number" ? { status: what, body: { message: "secret-token-xyz" } } : what));
    const e = await rejects(createGithubIssuesAdapter(options(api)).get("42"), code);
    assert.ok(!e.message.includes("secret-token-xyz"), "an answer body never reaches the message");
  }
  const { api } = fakeApi(() => ({ status: 200, body: undefined }));
  await rejects(createGithubIssuesAdapter(options(api)).get("42"), "BAD_ANSWER");
});

test("an issue number that names a pull request is not a ticket", async () => {
  const { api } = fakeApi(() => OK(issueJson({ pull_request: { url: "x" } })));
  await rejects(createGithubIssuesAdapter(options(api)).get("42"), "NOT_FOUND");
});

test("a ticket reference is an issue number: nothing else is placed into a path", async () => {
  const { api, log } = fakeApi(() => OK(issueJson()));
  const a = createGithubIssuesAdapter(options(api));
  for (const ref of ["", "0", "01", "1/../2", "1?x=1", "-1", "4294967296000", "4 2", "42\n"]) {
    await rejects(a.get(ref), "INVALID_REQUEST");
    await rejects(a.comment(ref, "x"), "INVALID_REQUEST");
    await rejects(a.transition(ref, "claimed"), "INVALID_REQUEST");
    await rejects(a.closure(ref), "INVALID_REQUEST");
  }
  assert.deepEqual(log, []);
});

const page = (n: number, prs = 0) =>
  Array.from({ length: n }, (_, i) => issueJson({ number: i + 1, html_url: `https://github.com/acme/site/issues/${i + 1}`, ...(i < prs ? { pull_request: {} } : {}) }));

test("listReady asks for open tickets with every ready label, and stops at the first short page", async () => {
  const { api, log } = fakeApi(() => OK(page(2)));
  const out = await createGithubIssuesAdapter(options(api, { readyLabels: ["kiln:ready", "team a"], perPage: 3 })).listReady();
  assert.deepEqual(log.map((c) => c.path), ["/repos/acme/site/issues?state=open&labels=kiln%3Aready%2Cteam%20a&per_page=3&page=1"]);
  assert.equal(out.tickets.length, 2);
  assert.equal(out.truncated, false);
});

test("listReady counts a page before it drops pull requests, so a page full of PRs does not end the list early", async () => {
  const pages = [page(3, 3), page(3, 1), page(1)];
  const { api, log } = fakeApi(() => OK(pages.shift()));
  const out = await createGithubIssuesAdapter(options(api, { perPage: 3 })).listReady();
  assert.equal(log.length, 3);
  assert.equal(out.tickets.length, 0 + 2 + 1);
  assert.equal(out.truncated, false);
});

test("listReady stops at the page bound and says so; it never reads the bound as the end", async () => {
  const { api, log } = fakeApi(() => OK(page(2)));
  const out = await createGithubIssuesAdapter(options(api, { perPage: 2, maxPages: 3 })).listReady();
  assert.equal(log.length, 3);
  assert.equal(out.tickets.length, 6);
  assert.equal(out.truncated, true);
});

test("listReady rejects a page with more items than asked for, and a page that breaks the shape", async () => {
  await rejects(createGithubIssuesAdapter(options(fakeApi(() => OK(page(4))).api, { perPage: 3 })).listReady(), "BAD_ANSWER");
  await rejects(createGithubIssuesAdapter(options(fakeApi(() => OK({ items: [] })).api)).listReady(), "BAD_ANSWER");
  await rejects(createGithubIssuesAdapter(options(fakeApi(() => ({ status: 403, body: {} })).api)).listReady(), "UNEXPECTED_STATUS");
});

const labelHandler = (labels: string[], extra?: (c: Call) => ReturnType<typeof OK> | undefined) => (c: Call) =>
  extra?.(c) ?? (c.method === "GET" ? OK(issueJson({ labels: labels.map((name) => ({ name })) })) : OK([]));

test("claimed adds the claimed label, removes the ready label and any other state label, and touches nothing else", async () => {
  const { api, log } = fakeApi(labelHandler(["kiln:ready", "kiln:blocked", "bug"]));
  const r = await createGithubIssuesAdapter(options(api)).transition("42", "claimed");
  assert.deepEqual(r, { phase: "claimed" });
  assert.deepEqual(log, [
    { method: "GET", path: "/repos/acme/site/issues/42" },
    { method: "POST", path: "/repos/acme/site/issues/42/labels", body: { labels: ["kiln:running"] } },
    { method: "DELETE", path: "/repos/acme/site/issues/42/labels/kiln%3Ablocked" },
    { method: "DELETE", path: "/repos/acme/site/issues/42/labels/kiln%3Aready" },
  ]);
});

test("needs-clarification keeps the ready label; an already-set label is not added again; a label that vanished is not an error", async () => {
  const a = fakeApi(labelHandler(["kiln:ready", "kiln:needs-clarification", "kiln:running"], (c) => (c.method === "DELETE" ? { status: 404, body: {} } : undefined)));
  await createGithubIssuesAdapter(options(a.api)).transition("42", "needs-clarification");
  assert.deepEqual(a.log.map((c) => `${c.method} ${c.path}`), ["GET /repos/acme/site/issues/42", "DELETE /repos/acme/site/issues/42/labels/kiln%3Arunning"]);
});

const ENGINE_CLOSED = issueJson({ state: "closed", state_reason: "completed", closed_at: "2026-12-05T08:30:01Z", closed_by: { login: "Kiln-App[bot]" }, labels: [] });

test("done closes the ticket as completed and reads the close back: the record is GitHub's closed_at when the engine's own login closed it", async () => {
  let closed = false;
  const { api, log } = fakeApi((c) => {
    if (c.method === "PATCH") { closed = true; return OK({}); }
    if (c.method === "GET") return OK(closed ? ENGINE_CLOSED : issueJson({ labels: [{ name: "kiln:review" }] }));
    return OK([]);
  });
  const r = await createGithubIssuesAdapter(options(api)).transition("42", "done");
  assert.deepEqual(r, { phase: "done", engineClosure: { ticket: "https://github.com/acme/site/issues/42", at: "2026-12-05T08:30:01Z" } });
  assert.deepEqual(log.map((c) => `${c.method} ${c.path}`), [
    "GET /repos/acme/site/issues/42",
    "DELETE /repos/acme/site/issues/42/labels/kiln%3Areview",
    "PATCH /repos/acme/site/issues/42",
    "GET /repos/acme/site/issues/42",
  ], "the labels are cleaned first and the close comes after: a label failure never loses the record of the close");
  assert.deepEqual(log[2]?.body, { state: "closed", state_reason: "completed" });
});

test("a person who closed the ticket between our read and our write is not recorded as the engine", async () => {
  let closed = false;
  const byPerson = issueJson({ state: "closed", state_reason: "completed", closed_at: "2026-12-05T08:30:00Z", closed_by: { login: "maintainer" }, labels: [] });
  const { api } = fakeApi((c) => (c.method === "PATCH" ? ((closed = true), OK({})) : c.method === "GET" ? OK(closed ? byPerson : issueJson({ labels: [] })) : OK([])));
  assert.deepEqual(await createGithubIssuesAdapter(options(api)).transition("42", "done"), { phase: "done", alreadyClosed: true });
  const none = fakeApi((c) => (c.method === "PATCH" ? ((closed = true), OK({})) : c.method === "GET" ? OK(closed ? { ...byPerson, closed_by: null } : issueJson({ labels: [] })) : OK([])));
  closed = false;
  assert.deepEqual(await createGithubIssuesAdapter(options(none.api)).transition("42", "done"), { phase: "done", alreadyClosed: true });
});

test("done on a ticket that is already closed makes no record: that close is not ours", async () => {
  const { api, log } = fakeApi((c) => (c.method === "GET" ? OK(issueJson({ state: "closed", closed_at: "2026-12-04T00:00:00Z", labels: [] })) : OK([])));
  const r = await createGithubIssuesAdapter(options(api)).transition("42", "done");
  assert.deepEqual(r, { phase: "done", alreadyClosed: true });
  assert.deepEqual(log.map((c) => c.method), ["GET"]);
});

test("done does not trust a close that GitHub did not confirm", async () => {
  for (const answer of [issueJson({ state: "open" }), issueJson({ state: "closed", closed_at: null })]) {
    let closed = false;
    const { api } = fakeApi((c) => (c.method === "PATCH" ? ((closed = true), OK({})) : closed ? OK(answer) : OK(issueJson({ labels: [] }))));
    await rejects(createGithubIssuesAdapter(options(api)).transition("42", "done"), "BAD_ANSWER");
  }
});

test("comment posts the text as given and returns GitHub's id and time; an empty or oversized text is refused before any call", async () => {
  const { api, log } = fakeApi(() => OK({ id: 7, created_at: "2026-12-05T08:30:01Z" }, 201));
  const a = createGithubIssuesAdapter(options(api));
  assert.deepEqual(await a.comment("42", "hello"), { id: 7, at: "2026-12-05T08:30:01Z" });
  assert.deepEqual(log, [{ method: "POST", path: "/repos/acme/site/issues/42/comments", body: { body: "hello" } }]);
  await rejects(a.comment("42", "  \n"), "INVALID_REQUEST");
  await rejects(a.comment("42", "x".repeat(10_001)), "INVALID_REQUEST");
  assert.equal((await a.comment("42", "😀".repeat(10_000))).id, 7, "10000 characters pass, counted in characters");
  assert.equal(log.length, 2);
});

test("linkPr posts one comment with the engine's marker and never edits the ticket body (an edit would change the content hash)", async () => {
  const { api, log } = fakeApi((c) => (c.method === "GET" ? OK([]) : OK({ id: 9, created_at: "2026-12-05T08:30:01Z" }, 201)));
  const a = createGithubIssuesAdapter(options(api));
  await a.linkPr("42", "https://github.com/acme/site/pull/50");
  assert.deepEqual(log.map((c) => `${c.method} ${c.path}`), ["GET /repos/acme/site/issues/42/comments?per_page=30&page=1", "POST /repos/acme/site/issues/42/comments"]);
  assert.match(String((log[1]?.body as { body: string }).body), /^<!-- kiln:pr-link [0-9a-f]{16} -->\n.*pull\/50/s);
  for (const url of ["http://github.com/a/b/pull/1", "https://github.com/a/b/pull/1 ![x](y)", "javascript:alert(1)", "https://x/\n"]) {
    await rejects(a.linkPr("42", url), "INVALID_REQUEST");
  }
  assert.equal(log.length, 2);
});

const closedIssue = (over: Record<string, unknown> = {}) => issueJson({ state: "closed", state_reason: "completed", closed_at: "2026-12-05T08:30:01Z", ...over });
const closedEv = (at: string, commit: string | null) => ({ event: "closed", created_at: at, commit_id: commit });

test("closure of an open ticket needs no events call", async () => {
  const { api, log } = fakeApi(() => OK(issueJson()));
  assert.deepEqual(await createGithubIssuesAdapter(options(api)).closure("42"), { open: true });
  assert.equal(log.length, 1);
});

test("closure reports the close time and reason, and whether the latest close came with a commit", async () => {
  const run = async (events: unknown[], issue = closedIssue()) => {
    const { api } = fakeApi((c) => (c.path.includes("/events") ? OK(events) : OK(issue)));
    return createGithubIssuesAdapter(options(api)).closure("42");
  };
  const at = "2026-12-05T08:30:01Z";
  assert.deepEqual(await run([closedEv(at, null)]), { open: false, closedAt: at, stateReason: "completed", viaCommit: false, closedBy: null });
  const by = (await run([closedEv(at, null)], closedIssue({ closed_by: { login: "dave", type: "User" } }))) as { closedBy: unknown };
  assert.deepEqual(by.closedBy, { login: "dave", person: true });
  const bot = (await run([closedEv(at, null)], closedIssue({ closed_by: { login: "x[bot]", type: "Bot" } }))) as { closedBy: unknown };
  assert.deepEqual(bot.closedBy, { login: "x[bot]", person: false });
  assert.equal((await run([closedEv(at, "abc123")]) as { viaCommit: boolean }).viaCommit, true);
  // An earlier close with a commit does not count: only the latest close made this `closed_at`.
  assert.equal((await run([closedEv("2026-12-01T00:00:00Z", "abc"), { event: "reopened", created_at: "2026-12-02T00:00:00Z" }, closedEv(at, null)]) as { viaCommit: boolean }).viaCommit, false);
  // Unclear reads as a person's close: no close event, a time that does not match, an empty commit id.
  assert.equal((await run([]) as { viaCommit: boolean }).viaCommit, false);
  // Two closes in the same second: the LATEST event decides, even when an earlier one carried a commit.
  assert.equal((await run([closedEv(at, "abc"), { event: "reopened", created_at: at }, closedEv(at, null)]) as { viaCommit: boolean }).viaCommit, false);
  assert.equal((await run([closedEv("2026-12-05T08:30:02Z", "abc")]) as { viaCommit: boolean }).viaCommit, false);
  assert.equal((await run([closedEv(at, "")]) as { viaCommit: boolean }).viaCommit, false);
  assert.equal((await run([closedEv(at, null)], closedIssue({ state_reason: "not_planned" })) as { stateReason: string }).stateReason, "not_planned");
});

test("closure reads every events page up to the bound; a full last page at the bound is TRUNCATED, never 'not closed by a commit'", async () => {
  const full = Array.from({ length: 100 }, () => ({ event: "labeled" }));
  const at = "2026-12-05T08:30:01Z";
  const pages = [full, [closedEv(at, "abc"), ...full.slice(1)]];
  const a = fakeApi((c) => (c.path.includes("/events") ? OK(pages.shift() ?? []) : OK(closedIssue())));
  assert.equal(((await createGithubIssuesAdapter(options(a.api)).closure("42")) as { viaCommit: boolean }).viaCommit, true, "the commit close is on page 2 of 3");
  assert.equal(a.log.filter((c) => c.path.includes("/events")).length, 3);
  const b = fakeApi((c) => (c.path.includes("/events") ? OK(full) : OK(closedIssue())));
  await rejects(createGithubIssuesAdapter(options(b.api, { maxEventPages: 2 })).closure("42"), "TRUNCATED");
  assert.equal(b.log.filter((c) => c.path.includes("/events")).length, 2);
  await rejects(createGithubIssuesAdapter(options(fakeApi((c) => (c.path.includes("/events") ? { status: 500, body: {} } : OK(closedIssue()))).api)).closure("42"), "UNEXPECTED_STATUS");
  const noTime = fakeApi((c) => (c.path.includes("/events") ? OK([]) : OK(closedIssue({ closed_at: null }))));
  await rejects(createGithubIssuesAdapter(options(noTime.api)).closure("42"), "BAD_ANSWER");
  assert.deepEqual(noTime.log.map((c) => c.path), ["/repos/acme/site/issues/42"], "no events are read for an answer that is already wrong");
});

test("the settings are validated: a bad owner, repo, label or bound is INVALID_CONFIG", () => {
  const { api } = fakeApi(() => OK({}));
  const bad = [
    { owner: "a/b" }, { owner: ".." }, { repo: "r?x" }, { readyLabels: [] }, { readyLabels: ["a(b)"] }, { readyLabels: ["x*"] },
    { states: { claimed: "kiln:running", review: "kiln:review", blocked: "kiln:blocked", done: "kiln:done" } },
    { states: { claimed: "", review: "r", blocked: "b" } }, { perPage: 0 }, { perPage: 101 }, { maxPages: 0 }, { maxEventPages: 51 },
  ];
  for (const over of bad) {
    assert.throws(() => createGithubIssuesAdapter(options(api, over)), (e: unknown) => e instanceof TrackerError && e.code === "INVALID_CONFIG", JSON.stringify(over));
  }
});

test("every TrackerErrorCode is classified, and nothing else is", () => {
  const src = readFileSync(new URL("./types.ts", import.meta.url), "utf8");
  const union = /export type TrackerErrorCode =([\s\S]*?);/.exec(src)?.[1] ?? "";
  const codes = [...union.matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]!).sort();
  assert.ok(codes.length >= 7);
  assert.deepEqual(Object.keys(TRACKER_ERROR_CLASS).sort(), codes);
  assert.equal(new TrackerError("UPSTREAM", "x").errorClass, "infra");
  assert.equal(new TrackerError("INVALID_REQUEST", "x").errorClass, "policy");
  assert.equal(new TrackerError("NOT_FOUND", "x").errorClass, "config");
});

test("listComments reads the comments with their ids and authors, marks only user accounts as persons, and says when it stopped at its bound", async () => {
  const page = (n: number) => Array.from({ length: 100 }, (_, i) => ({ id: n * 100 + i + 1, body: "x", user: { login: "maint", type: "User" } }));
  const one = fakeApi(() => OK([
    { id: 5, body: "hello", user: { login: "maint", type: "User" } },
    { id: 6, body: null, user: { login: "app[bot]", type: "Bot" } },
    { id: 7, body: "gone", user: null },
  ]));
  const r = await createGithubIssuesAdapter(options(one.api)).listComments("42");
  assert.deepEqual(r, { comments: [{ id: 5, login: "maint", person: true, body: "hello" }, { id: 6, login: "app[bot]", person: false, body: "" }, { id: 7, login: null, person: false, body: "gone" }], truncated: false });
  assert.deepEqual(one.log, [{ method: "GET", path: "/repos/acme/site/issues/42/comments?per_page=100&page=1" }]);
  let n = 0;
  const flood = fakeApi(() => OK(page(n++)));
  const f = await createGithubIssuesAdapter(options(flood.api)).listComments("42");
  assert.equal(f.truncated, true);
  assert.equal(f.comments.length, 1000);
  assert.equal(flood.log.length, 10, "ten pages and no more");
  await rejects(createGithubIssuesAdapter(options(fakeApi(() => OK([{ id: "x", body: "", user: null }])).api)).listComments("42"), "BAD_ANSWER");
  await rejects(createGithubIssuesAdapter(options(fakeApi(() => OK([])).api)).listComments("4/2"), "INVALID_REQUEST");
});
