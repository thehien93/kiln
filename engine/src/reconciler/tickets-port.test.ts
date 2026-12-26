import assert from "node:assert/strict";
import { test } from "node:test";
import { contentHash, parseTicket } from "../intake/index.ts";
import { listNotices, recordCommentIntent } from "../store/index.ts";
import { ENGINE_LOGIN, FakeIssues } from "./ports-testkit.ts";
import { markerOf } from "./ids.ts";
import { humanNotifier } from "./notify.ts";
import { COMMENT_PAGE_BOUND } from "../tracker/provenance.ts";
import { githubTicketsPort, TicketUnsettledError } from "./tickets-port.ts";
import { PROJECT, rig } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";

async function world(redact: (t: string) => string = (t) => t) {
  const gh = await new FakeIssues().start();
  const r = rig();
  gh.time = () => r.clock.now().getTime();
  const n = humanNotifier({ store: r.store, project: PROJECT, redact });
  const tickets = githubTicketsPort({ adapter: gh.adapter(), redact, store: r.store, clock: r.clock.now, project: PROJECT, notice: n.notice });
  r.deps.tickets = tickets;
  r.deps.signal = n.signal;
  r.task("proj#1", "RUNNING", { claimed: true });
  return { gh, r, tickets, done: async () => { r.cleanup(); await gh.stop(); } };
}
const strangerEdit = (gh: FakeIssues): void => {
  gh.body = "Changed by a stranger.\n\n## Acceptance criteria\n- it does evil\n";
  gh.lastEditedAt = "2026-01-05T00:00:00Z";
  gh.editor = { login: "mallory", type: "User" };
};
const notes = (gh: FakeIssues) => gh.comments.filter((c) => c.user === ENGINE_LOGIN);

test("editTrusted and closeTrusted come from the snapshot: a writer's text is trusted, a stranger's edit is not, and a close by a person with write access is trusted", async () => {
  const w = await world();
  assert.equal((await w.tickets.read("1")).editTrusted, true);
  strangerEdit(w.gh);
  assert.equal((await w.tickets.read("1")).editTrusted, false);
  w.gh.state = "closed";
  w.gh.closedBy = { login: "alice", type: "User" };
  w.gh.events = [{ event: "closed", created_at: "2026-02-01T00:00:00Z", actor: { login: "alice", type: "User" } }];
  const r1 = await w.tickets.read("1");
  assert.deepEqual([r1.closure.open, r1.closeTrusted], [false, true]);
  w.gh.closedBy = { login: "mallory", type: "User" };
  assert.equal((await w.tickets.read("1")).closeTrusted, false);
  w.gh.closedBy = { login: "alice", type: "Bot" };
  assert.equal((await w.tickets.read("1")).closeTrusted, false, "a bot is not a person");
  await w.done();
});

test("a stranger's edit through the real tick: one comment of the engine's own account, one notice, and a second tick adds neither", async () => {
  const w = await world();
  await reconcileTick(w.r.deps);
  strangerEdit(w.gh);
  await reconcileTick(w.r.deps);
  assert.equal(notes(w.gh).length, 1);
  assert.match(notes(w.gh)[0]!.body, /^<!-- kiln:note [0-9a-f]{24} -->\n/);
  assert.deepEqual(listNotices(w.r.store, PROJECT).notices.map((x) => x.kind), ["ticket-edited-untrusted"]);
  await reconcileTick(w.r.deps);
  assert.equal(w.gh.posts().length, 1, "exactly one POST in the whole log");
  assert.equal(w.r.store.getTask("proj#1")?.status, "RUNNING", "an untrusted edit stops nothing");
  await w.done();
});

test("a stranger who posts the engine's marker first does not silence the engine's comment", async () => {
  const w = await world();
  await reconcileTick(w.r.deps);
  strangerEdit(w.gh);
  const hash = contentHash(parseTicket((await w.tickets.read("1")).ticket));
  w.gh.comments.push({ user: "mallory", body: `${markerOf("note", "proj#1", `edit-untrusted:${hash}`)}\nnothing to see` });
  await reconcileTick(w.r.deps);
  assert.equal(notes(w.gh).length, 1, "the engine still posted");
  await reconcileTick(w.r.deps);
  assert.equal(notes(w.gh).length, 1, "and its own marker stops a second post");
  await w.done();
});

test("a 404, a 500 and an answer cut off are unknown: a finding, no comment, no state change, never 'gone'", async () => {
  const faults: [string, (m: string, p: string) => { status: number; body?: string } | undefined][] = [
    ["404 on the issue", (m, p) => (m === "GET" && p === "/repos/acme/app/issues/1" ? { status: 404 } : undefined)],
    ["500 on the history", (m, p) => (p.startsWith("/repos/acme/app/issues/1/events") ? { status: 500 } : undefined)],
    ["500 on the permission", (_m, p) => (p.includes("/collaborators/") ? { status: 500 } : undefined)],
    ["a body cut off", (m, p) => (m === "POST" && p === "/graphql" ? { status: 200, body: '{"data":{"repository":{"issue":{"createdAt":"2026' } : undefined)],
  ];
  for (const [name, fault] of faults) {
    const w = await world();
    await reconcileTick(w.r.deps);
    strangerEdit(w.gh);
    w.gh.fault = fault;
    const before = w.r.snapshot();
    const rep = await reconcileTick(w.r.deps);
    assert.ok(rep.findings.some((f) => f.phase === "ticket" && f.code === "unknown-evidence"), name);
    assert.equal(w.gh.posts().length, 0, name);
    assert.equal(w.r.snapshot(), before, `${name}: the store is unchanged`);
    await w.done();
  }
});

test("a comment list whose newest page cannot be read posts nothing and is tried again every tick; once it reads, one comment and the id is stored", async () => {
  const w = await world();
  await reconcileTick(w.r.deps);
  strangerEdit(w.gh);
  for (let i = 0; i < 250; i++) w.gh.comments.push({ user: "bob", body: `chatter ${i}`, at: "2026-01-02T00:00:00.000Z" });
  w.gh.fault = (_m, p) => (p.includes("/comments?per_page=100&page=3") ? { status: 500 } : undefined);
  for (let i = 0; i < 3; i++) await reconcileTick(w.r.deps);
  assert.equal(w.gh.posts().length, 0, "the newest page failed: the marker cannot be ruled out, so nothing is posted");
  w.gh.fault = undefined;
  await reconcileTick(w.r.deps);
  assert.equal(notes(w.gh).length, 1);
  const reads = w.gh.log.filter((l) => l.includes("/comments?")).length;
  await reconcileTick(w.r.deps);
  assert.equal(w.gh.log.filter((l) => l.includes("/comments?")).length, reads, "the comment's id is stored: no list is read again");
  await w.done();
});

test("a ticket that changes during every read is unsettled: a throw, no comment, no signal", async () => {
  const w = await world();
  await reconcileTick(w.r.deps);
  let n = 0;
  w.gh.fault = (m, p) => { if (m === "GET" && p === "/repos/acme/app/issues/1") w.gh.lastEditedAt = `2026-03-0${(++n % 9) + 1}T00:00:00Z`; return undefined; };
  await assert.rejects(w.tickets.read("1"), TicketUnsettledError);
  strangerEdit(w.gh);
  const rep = await reconcileTick(w.r.deps);
  assert.ok(rep.findings.some((f) => f.code === "unknown-evidence"));
  assert.equal(w.gh.posts().length, 0);
  assert.equal(listNotices(w.r.store, PROJECT).notices.length, 0);
  await w.done();
});

test("the comment text is sanitized, redacted, then cut in bytes: a secret that straddles the cut is gone and the comment fits the tracker's limit", async () => {
  const redact = (t: string): string => t.replace(/SECRET-[A-Z0-9]{12}/g, "[redacted]");
  const w = await world(redact);
  const text = `\u001b[31mred\u001b[0m ${"x".repeat(9790)}SECRET-ABCDEFGHIJKL${"x".repeat(50)}`;
  const marker = markerOf("note", "proj#1", "k");
  await w.tickets.commentOnce("1", marker, text);
  const body = notes(w.gh)[0]!.body;
  assert.ok(!body.includes("\u001b"));
  assert.ok(!body.includes("SECRET"), "no part of the secret");
  assert.ok(Array.from(body).length <= 10_000);
  assert.ok(body.includes("[redac"), "the redacted text was cut, not the raw one: the cut falls inside the placeholder");
  assert.ok(body.startsWith(marker));
  await w.done();
});

const OLD = "2025-06-01T00:00:00.000Z";
const LATER = "2026-01-02T00:00:00.000Z";
const flood = (gh: FakeIssues, n: number, at: string): void => { for (let i = 0; i < n; i++) gh.comments.push({ user: `stranger${i % 7}`, body: `noise ${i}`, at }); };

test("1,000 comments of strangers from before the intent do not silence the engine: it asks only since its intent and posts once", async () => {
  const w = await world();
  flood(w.gh, 1000, OLD);
  const marker = markerOf("note", "proj#1", "k");
  assert.deepEqual(await w.tickets.commentOnce("1", marker, "hello"), { posted: true });
  assert.deepEqual(await w.tickets.commentOnce("1", marker, "hello"), { posted: false });
  assert.equal(w.gh.posts().length, 1);
  assert.ok(w.gh.log.some((l) => l.includes("/comments?per_page=100")), "the list was read");
  assert.ok(w.gh.log.filter((l) => l.includes("/comments?per_page=100")).every((l) => /&since=2025-12-31T23:59:50\.000Z$/.test(l)), "every search names GitHub's time at the intent minus the margin");
  assert.equal(w.r.store.getTask("proj#1")?.status, "RUNNING");
  await w.done();
});

test("a flood of 3000 comments after the intent: a comment of the engine inside it is found and never doubled; without one the search is bounded, one comment is posted, and its id ends all later reads", async () => {
  const w = await world();
  const marker = markerOf("note", "proj#1", "k2");
  recordCommentIntent(w.r.store, PROJECT, marker, "2026-01-01T00:00:00.000Z");
  flood(w.gh, 3000, LATER);
  w.gh.comments.splice(2900, 0, { user: ENGINE_LOGIN, body: `${marker}\nhello`, at: LATER });
  assert.deepEqual(await w.tickets.commentOnce("1", marker, "hello"), { posted: false });
  assert.equal(w.gh.posts().length, 0);
  const other = markerOf("note", "proj#1", "k3");
  recordCommentIntent(w.r.store, PROJECT, other, "2026-01-01T00:00:00.000Z");
  assert.deepEqual(await w.tickets.commentOnce("1", other, "hello"), { posted: true });
  const reads = w.gh.log.filter((l) => l.includes("/comments?")).length;
  assert.ok(reads <= 2 * COMMENT_PAGE_BOUND, "both searches are bounded");
  for (let i = 0; i < 3; i++) assert.deepEqual(await w.tickets.commentOnce("1", other, "hello"), { posted: false });
  assert.equal(w.gh.log.filter((l) => l.includes("/comments?")).length, reads, "an id in the store: no request at all");
  assert.equal(w.gh.posts().length, 1);
  assert.deepEqual(listNotices(w.r.store, PROJECT).notices, [], "nothing is left undecided, so nobody is told");
  await w.done();
});

test("through the real tick: a flood after the intent leaves the other tasks and the other duties running, with no error finding, and the comment is written once", async () => {
  const w = await world();
  w.r.task("proj#2", "QUEUED");
  await reconcileTick(w.r.deps);
  strangerEdit(w.gh);
  const hash = contentHash(parseTicket((await w.tickets.read("1")).ticket));
  recordCommentIntent(w.r.store, PROJECT, markerOf("note", "proj#1", `edit-untrusted:${hash}`), "2026-01-01T00:00:00.000Z");
  flood(w.gh, 3000, LATER);
  for (let i = 0; i < 3; i++) {
    const rep = await reconcileTick(w.r.deps);
    assert.deepEqual(rep.findings.filter((f) => f.code === "error"), []);
    assert.ok(rep.skipped.length === 0, "no task was skipped");
  }
  assert.equal(w.gh.posts().length, 1, "written once, then certain from the store");
  assert.deepEqual(listNotices(w.r.store, PROJECT).notices.map((x) => x.kind), ["ticket-edited-untrusted"]);
  await w.done();
});
