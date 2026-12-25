// Week 4 acceptance, the Reconciler tests of spec section 11, through the production `kiln start`: a real process with the real intake, loop, Finalize and
// reconciler over the store. Only GitHub (a file-backed fake, edited between two runs of the engine the way a person edits it) and the model are fake.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readNet } from "../../src/start/fake-net.ts";
import { lines, reader, start, stopAndExpect, wait } from "../../src/start/process-kit.ts";
import type { Rig } from "../../src/start/process-kit.ts";
import { TASK_ID, accepted, asPerson, issueOf, pullOf } from "./accepted-kit.ts";

const OTHER = "e".repeat(40);
const MERGE = "d".repeat(40);
const net = (r: Rig) => readNet(r.net);
const task = (r: Rig, id: string) => { const s = reader(r); try { return s.getTask(id); } finally { s.close(); } };
const eventsOf = (r: Rig, id: string) => { const s = reader(r); try { return s.listEvents(id); } finally { s.close(); } };

/** The engine runs once: the accepted task gets its draft PR and the ticket its link, and the engine stops. */
async function withOpenPr(): Promise<Rig> {
  const r = await accepted();
  const c = start(r);
  await wait("the PR is open and linked", () => (net(r).pulls ?? []).length === 1 && eventsOf(r, TASK_ID).some((e) => e.type === "pr.linked"), c, 60_000);
  await wait("the ticket is seen once by the reconciler", () => eventsOf(r, TASK_ID).some((e) => e.type === "ticket.seen"), c, 30_000);
  await stopAndExpect(c);
  return r;
}
async function runUntil(r: Rig, what: string, cond: () => boolean): Promise<void> {
  const c = start(r);
  try {
    await wait(what, cond, c, 60_000);
    await stopAndExpect(c);
  } catch (e) {
    throw new Error(`${String(e)}; net: ${lines(r, "net.log").filter((l) => /pulls|PATCH|comments/.test(l)).slice(-6).join(" | ")}`);
  } finally { c.proc.kill("SIGKILL"); }
}

test("a ticket edited while its PR is open: v1 is CANCELLED, its PR is closed with a comment that names v2, v2 exists", async () => {
  const r = await withOpenPr();
  try {
    asPerson(r, (s) => { Object.assign(issueOf(s), { body: `${issueOf(s).body}\n- Given a new rule, When it is used, Then it holds.`, editedAt: "2026-12-02T10:00:00Z", editor: "maint" }); });
    await runUntil(r, "v1 cancelled and v2 made", () => task(r, TASK_ID)?.status === "CANCELLED" && task(r, `${TASK_ID}@v2`) !== undefined && pullOf(net(r)).state === "closed");
    assert.equal(task(r, TASK_ID)?.status, "CANCELLED");
    assert.equal(pullOf(net(r)).state, "closed", "the PR of v1 is closed");
    assert.ok((pullOf(net(r)).comments ?? []).some((c) => /v2/.test(c.body)), "the comment on the closed PR names v2");
  } finally { await r.cleanup(); }
});

test("a ticket closed by a person while its task is BLOCKED with an open PR: CANCELLED and the PR is closed", async () => {
  const r = await withOpenPr();
  try {
    asPerson(r, (s) => { pullOf(s).sha = OTHER; }); // somebody pushed to the branch: the engine blocks the task
    await runUntil(r, "BLOCKED with the PR still open", () => task(r, TASK_ID)?.status === "BLOCKED");
    assert.equal(pullOf(net(r)).state ?? "open", "open");
    asPerson(r, (s) => { Object.assign(issueOf(s), { state: "closed", closedAt: "2026-12-02T11:00:00Z", closedBy: "maint", stateReason: "not_planned" }); });
    await runUntil(r, "CANCELLED and the PR closed", () => task(r, TASK_ID)?.status === "CANCELLED" && pullOf(net(r)).state === "closed");
    assert.equal(task(r, TASK_ID)?.status, "CANCELLED");
  } finally { await r.cleanup(); }
});

test("a ticket edited after the merge: one comment, one signal, the task stays merged, nothing is cancelled", async () => {
  const r = await withOpenPr();
  try {
    asPerson(r, (s) => { Object.assign(pullOf(s), { state: "closed", mergedAt: "2026-12-02T09:00:00Z", mergeSha: MERGE }); });
    await runUntil(r, "MERGED", () => ["MERGED", "LEARNING", "DONE"].includes(task(r, TASK_ID)?.status ?? ""));
    const merged = task(r, TASK_ID)?.status;
    asPerson(r, (s) => { Object.assign(issueOf(s), { body: `${issueOf(s).body}\n- late change`, editedAt: "2026-12-02T12:00:00Z", editor: "maint" }); });
    await runUntil(r, "the comment about the late edit", () => issueOf(net(r)).comments.some((c) => /merged/i.test(c.body) && !/kiln:pr/.test(c.body)));
    const seen = lines(r, "net.log").filter((l) => /^GET \S+\/issues\/1$/.test(l)).length;
    await runUntil(r, "three more ticks of the reconciler", () => lines(r, "net.log").filter((l) => /^GET \S+\/issues\/1$/.test(l)).length >= seen + 3);
    assert.equal(task(r, TASK_ID)?.status, merged, "no transition");
    assert.equal(task(r, `${TASK_ID}@v2`), undefined, "no new version");
    assert.equal(issueOf(net(r)).comments.filter((c) => /merged/i.test(c.body) && !/kiln:pr/.test(c.body)).length, 1, "one comment, not one per tick");
  } finally { await r.cleanup(); }
});
