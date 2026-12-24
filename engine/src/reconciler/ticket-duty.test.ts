import assert from "node:assert/strict";
import { test } from "node:test";
import { ENGINE, openRead, rig, sha, ticket } from "./testkit.ts";
import type { Rig } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";

const BRANCH = "kiln/proj-1";
const edited = (o: Partial<ReturnType<typeof ticket>> = {}) => openRead({ ticket: ticket({ title: "A new title", ...o }) });
const status = (r: Rig, id: string) => r.store.getTask(id)?.status;
const types = (r: Rig, id: string) => r.store.listEvents(id).map((e) => e.type);
const lastEvent = (r: Rig, id: string) => (r.store.listEvents(id).filter((e) => e.type === "task.transition").at(-1)?.payload as { event: string }).event;

async function claimed(state: "PR_OPEN" | "BLOCKED" | "RUNNING" | "MERGE_QUEUED" = "PR_OPEN") {
  const r = rig();
  r.task("proj#1", state, { claimed: true, pr: 101 });
  r.store.beginPush("proj", `refs/heads/${BRANCH}`, sha(2));
  r.store.promotePush("proj", `refs/heads/${BRANCH}`);
  r.github.addPr({ headRef: BRANCH, headSha: sha(2) });
  r.state.reads.set("1", openRead());
  await reconcileTick(r.deps); // first sight: the baseline
  return r;
}

test("an edited ticket with a PR open: v1 CANCELLED, v2 made from v1's branch in INTAKE, the PR closed with a comment that names v2", async () => {
  for (const state of ["PR_OPEN", "BLOCKED", "RUNNING", "MERGE_QUEUED"] as const) {
    const r = await claimed(state);
    r.state.reads.set("1", edited());
    for (let i = 0; i < 3; i++) await reconcileTick(r.deps);
    assert.equal(status(r, "proj#1"), "CANCELLED", state);
    assert.equal(lastEvent(r, "proj#1"), "ticket-edited");
    const v2 = r.store.getTask("proj#1@v2");
    assert.deepEqual([v2?.status, v2?.version, v2?.attempts, v2?.infra], ["INTAKE", 2, 0, 0], state);
    const created = r.store.listEvents("proj#1@v2").find((e) => e.type === "task.version_created")?.payload as Record<string, string>;
    assert.deepEqual({ s: created["supersedes"], from: created["fromBranch"], b: created["branch"] }, { s: "proj#1", from: "kiln/proj-1", b: "kiln/proj-1-v2" });
    assert.equal(r.github.prs[0]?.state, "closed", state);
    assert.equal(r.github.comments.length, 1);
    assert.match(r.github.comments[0]?.body ?? "", /proj#1@v2/);
    const before = r.snapshot();
    const writes = r.github.log.filter((l) => !l.startsWith("GET")).length;
    await reconcileTick(r.deps);
    assert.equal(r.snapshot(), before, `${state}: a second tick changes nothing`);
    assert.equal(r.github.log.filter((l) => !l.startsWith("GET")).length, writes);
    r.cleanup();
  }
});

test("the hash is the text a person wrote: labels, timestamps and state do not make a version, a changed title does", async () => {
  const r = await claimed();
  r.state.reads.set("1", openRead({ ticket: ticket({ labels: ["kiln", "ready"], updatedAt: "2027-01-01T00:00:00Z" }) }));
  await reconcileTick(r.deps);
  assert.equal(status(r, "proj#1"), "PR_OPEN");
  r.state.reads.set("1", edited());
  await reconcileTick(r.deps);
  assert.equal(status(r, "proj#1"), "CANCELLED");
  r.cleanup();
});

test("an untrusted edit of a claimed ticket cancels nothing: one comment and one signal, however many ticks; a trusted one later still works", async () => {
  const r = await claimed();
  r.state.reads.set("1", { ...edited(), editTrusted: false });
  for (let i = 0; i < 3; i++) await reconcileTick(r.deps);
  assert.equal(status(r, "proj#1"), "PR_OPEN");
  assert.equal(r.log.filter((l) => l.startsWith("ticket.comment")).length, 1);
  assert.deepEqual(r.signals.map((s) => s.kind), ["ticket-edited-untrusted"]);
  assert.equal(r.store.getTask("proj#1@v2"), undefined);
  r.state.reads.set("1", edited());
  await reconcileTick(r.deps);
  assert.equal(status(r, "proj#1"), "CANCELLED");
  r.cleanup();
});

test("a ticket closed while BLOCKED: CANCELLED and the PR closed, with no v2; the engine's own record and an untrusted closer do not cancel", async () => {
  const r = await claimed("BLOCKED");
  r.state.reads.set("1", openRead({ ticket: ticket({ open: false, stateReason: "not_planned", closedAt: "2026-02-01T00:00:00Z" }), closure: { open: false, closedAt: "2026-02-01T00:00:00Z", stateReason: "not_planned", viaCommit: false, closedBy: null } }));
  await reconcileTick(r.deps);
  assert.equal(status(r, "proj#1"), "CANCELLED");
  assert.equal(lastEvent(r, "proj#1"), "ticket-cancelled");
  await reconcileTick(r.deps);
  assert.equal(r.github.prs[0]?.state, "closed");
  assert.equal(r.store.getTask("proj#1@v2"), undefined);
  r.cleanup();

  const mine = await claimed("BLOCKED");
  const closure = { open: false as const, closedAt: "2026-02-01T00:00:00Z", stateReason: "completed", viaCommit: false, closedBy: null };
  mine.store.appendEvent({ taskId: "proj#1", type: "ticket.closed_by_engine", payload: { ticket: ticket().url, at: closure.closedAt } });
  mine.state.reads.set("1", openRead({ closure }));
  await reconcileTick(mine.deps);
  assert.equal(status(mine, "proj#1"), "BLOCKED", "a close the engine recorded");
  mine.cleanup();

  const stranger = await claimed("BLOCKED");
  stranger.state.reads.set("1", openRead({ closure, closeTrusted: false }));
  for (let i = 0; i < 2; i++) await reconcileTick(stranger.deps);
  assert.equal(status(stranger, "proj#1"), "BLOCKED");
  assert.deepEqual(stranger.signals.map((s) => s.kind), ["ticket-closed-untrusted"]);
  stranger.cleanup();
});

test("before the first claim an edit stays in the same version (INTAKE), and so does a changed gate label; no v2", async () => {
  const r = rig();
  r.task("proj#1", "QUEUED", { claimed: false });
  r.state.reads.set("1", openRead());
  await reconcileTick(r.deps);
  r.state.reads.set("1", edited());
  await reconcileTick(r.deps);
  assert.equal(status(r, "proj#1"), "INTAKE");
  assert.equal(lastEvent(r, "proj#1"), "ticket-edited");
  const before = r.snapshot();
  await reconcileTick(r.deps);
  assert.equal(r.snapshot(), before);
  r.task("proj#2", "QUEUED", { claimed: false });
  r.state.reads.set("2", openRead({ ticket: ticket({ ref: "2", url: "https://github.com/acme/app/issues/2" }) }));
  await reconcileTick(r.deps);
  r.state.reads.set("2", openRead({ ticket: ticket({ ref: "2", url: "https://github.com/acme/app/issues/2", labels: ["auth"] }) }));
  await reconcileTick(r.deps);
  assert.equal(status(r, "proj#2"), "INTAKE", "a label of the gate runs the gate again");
  assert.equal(r.store.getTask("proj#1@v2"), undefined);
  r.cleanup();
});

test("an edit after the merge: one comment and one signal, no transition", async () => {
  const r = rig();
  r.task("proj#1", "MERGED", { claimed: true });
  r.state.reads.set("1", openRead());
  await reconcileTick(r.deps);
  r.state.reads.set("1", edited());
  for (let i = 0; i < 2; i++) await reconcileTick(r.deps);
  assert.equal(status(r, "proj#1"), "MERGED");
  assert.deepEqual(r.signals.map((s) => s.kind), ["ticket-edited-after-merge"]);
  assert.equal(r.log.filter((l) => l.startsWith("ticket.comment")).length, 1);
  r.cleanup();
});

// A crash between any two steps of the cancel-by-edit sequence is repaired by the next tick.
test("crash after v1 was cancelled and before v2 existed: the next tick makes v2, then closes the PR", async () => {
  const r = await claimed();
  r.state.reads.set("1", edited());
  await reconcileTick(r.deps); // CANCELLED only
  assert.equal(status(r, "proj#1"), "CANCELLED");
  assert.equal(r.store.getTask("proj#1@v2"), undefined);
  assert.equal(r.github.prs[0]?.state, "open");
  await reconcileTick(r.deps);
  assert.equal(status(r, "proj#1@v2"), "INTAKE");
  assert.equal(r.github.prs[0]?.state, "closed");
  r.cleanup();
});

test("the PR of a cancelled task is closed at every tick whatever happens to v2: the ticket unreadable, untrusted or closed", async () => {
  const faults: [string, (r: Awaited<ReturnType<typeof claimed>>) => void][] = [
    ["unreadable", (r) => { r.state.readFails = new Error("timeout"); }],
    ["edit not trusted", (r) => { r.state.reads.set("1", { ...edited(), editTrusted: false }); }],
    ["closed by a stranger", (r) => { r.state.reads.set("1", { ...edited(), editTrusted: false, closeTrusted: false, closure: { open: false, closedAt: "2026-12-02T00:00:00Z", stateReason: "completed", viaCommit: false, closedBy: { login: "mallory", person: true } } }); }],
  ];
  for (const [name, fault] of faults) {
    const r = await claimed();
    r.state.reads.set("1", edited());
    await reconcileTick(r.deps); // trusted edit: v1 CANCELLED
    assert.equal(r.store.getTask("proj#1")?.status, "CANCELLED", name);
    fault(r);
    await reconcileTick(r.deps);
    assert.equal(r.github.prs[0]?.state, "closed", `${name}: closed with no v2`);
    assert.equal(r.store.getTask("proj#1@v2"), undefined, `${name}: no v2 without a trusted open ticket`);
    r.state.readFails = undefined;
    r.state.reads.set("1", edited());
    await reconcileTick(r.deps);
    assert.ok(r.store.getTask("proj#1@v2"), `${name}: v2 once the ticket is trusted again`);
    assert.equal(r.github.comments.filter((c) => c.body.includes("kiln:pr-close")).length, 1, `${name}: one comment`);
    r.cleanup();
  }
});

test("the closing comment is posted once, also after a crash before its record: GitHub is asked first, and a stranger's marker does not count", async () => {
  const r = await claimed();
  r.state.reads.set("1", edited());
  for (let i = 0; i < 3; i++) await reconcileTick(r.deps);
  const marker = r.github.comments.find((c) => c.body.includes("kiln:pr-close"));
  assert.ok(marker);
  // the crash: the comment and the close happened, nothing of it was recorded, and a person reopened the PR
  r.github.prs[0]!.state = "open";
  const before = r.github.comments.length;
  const stranger = await claimed();
  stranger.github.comments.push({ number: 101, body: marker.body, author: "mallory" });
  stranger.state.reads.set("1", edited());
  for (let i = 0; i < 3; i++) await reconcileTick(stranger.deps);
  assert.equal(stranger.github.comments.filter((c) => c.author === undefined).length, 1, "the stranger's text did not stop the engine's comment");
  assert.equal(r.github.comments.length, before);
  r.cleanup();
  stranger.cleanup();
});

test("a PR that a person reopens after the engine closed it is not closed again", async () => {
  const r = await claimed();
  r.state.reads.set("1", edited());
  for (let i = 0; i < 3; i++) await reconcileTick(r.deps);
  const pr = r.github.prs[0];
  assert.ok(pr);
  pr.state = "open";
  await reconcileTick(r.deps);
  assert.equal(pr.state, "open");
  r.cleanup();
});

test("a PR opened by a person on the task branch is not closed (ownership)", async () => {
  const r = await claimed();
  const pr = r.github.prs[0];
  assert.ok(pr);
  pr.author = "mallory";
  r.state.reads.set("1", edited());
  for (let i = 0; i < 3; i++) await reconcileTick(r.deps);
  assert.equal(pr.state, "open");
  assert.ok(r.findings.some((f) => f.phase === "close-pr" && f.code === "NOT_OWNED"));
  assert.equal(ENGINE, "kiln[bot]");
  r.cleanup();
});

/** A copy of the deps whose k-th call to GitHub, the tracker or the base source fails: a crash at that step of the tick. */
function crashing(r: Rig, k: number): { deps: Rig["deps"]; fired: () => boolean } {
  let n = 0;
  const hit = (): void => { if (++n === k) throw new Error("crash"); };
  const wrap = <F extends (...a: never[]) => Promise<unknown>>(f: F): F => (async (...a: never[]) => { hit(); return f(...a); }) as F;
  const prs = r.deps.prs;
  const deps = {
    ...r.deps,
    tickets: { ...r.deps.tickets, read: wrap(r.deps.tickets.read), commentOnce: wrap(r.deps.tickets.commentOnce) },
    base: { ...r.deps.base, read: wrap(r.deps.base.read) },
    prs: { ...prs, listByBranch: wrap(prs.listByBranch), commentOnce: wrap(prs.commentOnce), close: wrap(prs.close), read: wrap(prs.read) },
  };
  return { deps, fired: () => n >= k };
}

const outcome = (r: Rig) => ({
  tasks: [...r.store.listEvents("proj#1"), ...r.store.listEvents("proj#1@v2")].filter((e) => e.type === "task.transition").map((e) => (e.payload as { event: string }).event),
  statuses: [r.store.getTask("proj#1")?.status, r.store.getTask("proj#1@v2")?.status],
  pr: r.github.prs[0]?.state,
  comments: r.github.comments.filter((c) => c.body.includes("kiln:pr-close")).length,
});

test("a crash at any step of the tick (every call to GitHub, the tracker or the base source) is repaired by the next ticks to the same end state", async () => {
  const ref = await claimed();
  ref.state.reads.set("1", edited());
  for (let i = 0; i < 8; i++) await reconcileTick(ref.deps);
  const want = outcome(ref);
  assert.deepEqual(want.statuses, ["CANCELLED", "INTAKE"]);
  assert.equal(want.pr, "closed");
  assert.equal(want.comments, 1);
  ref.cleanup();
  let crashes = 0;
  for (let k = 1; k <= 14; k++) {
    const r = await claimed();
    r.state.reads.set("1", edited());
    const c = crashing(r, k);
    for (let i = 0; i < 6; i++) await reconcileTick(c.deps); // the k-th call of these ticks crashes, once
    if (c.fired()) crashes++;
    for (let i = 0; i < 8; i++) await reconcileTick(r.deps);
    assert.deepEqual(outcome(r), want, `crash at call ${k}`);
    r.cleanup();
  }
  assert.ok(crashes >= 8, `the crash hit a real call in ${crashes} of 14 runs`);
});
