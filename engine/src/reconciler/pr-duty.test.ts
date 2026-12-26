import assert from "node:assert/strict";
import { test } from "node:test";
import { ENGINE, PROJECT, REPO, rig, sha } from "./testkit.ts";
import type { Rig } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";

const BRANCH = "kiln/proj-1";
const REF = `refs/heads/${BRANCH}`;
const PRE_MERGE = ["QUEUED", "PREPARING", "RUNNING", "VERIFYING", "EVALUATING", "PR_OPEN", "AWAIT_HUMAN", "MERGE_QUEUED", "BLOCKED"] as const;
const merged = { state: "closed" as const, mergedAt: "2026-12-01T00:00:00Z", mergeSha: sha(9), mergedBy: "alice", headSha: sha(2) };

const transitions = (r: Rig, id: string) => r.store.listEvents(id).filter((e) => e.type === "task.transition").map((e) => (e.payload as { event: string }).event);
const withPr = (r: Rig, id: string, state: (typeof PRE_MERGE)[number]) => {
  r.task(id, state, { claimed: true, pr: 101 });
  r.store.beginPush(PROJECT, REF, sha(2));
  r.store.promotePush(PROJECT, REF);
};

test("a person merges the PR: task.merged with the exact payload, then MERGED, in every state before MERGED", async () => {
  for (const state of PRE_MERGE) {
    const r = rig();
    withPr(r, "proj#1", state);
    r.github.addPr({ headRef: BRANCH, ...merged });
    const rep = await reconcileTick(r.deps);
    const ev = r.store.listEvents("proj#1").filter((e) => e.type === "task.merged");
    assert.deepEqual(ev.map((e) => e.payload), [{ mergeSha: sha(9), prHeadSha: sha(2), builtOn: [], by: "human" }], state);
    assert.equal(r.store.getTask("proj#1")?.status, "MERGED", state);
    assert.deepEqual(rep.applied, [{ taskId: "proj#1", event: "merged-externally", to: "MERGED" }], state);
    assert.ok(r.log.includes("stop proj#1"), `${state}: the run is stopped`);
    r.cleanup();
  }
});

test("a second tick on the same facts changes nothing (store and calls)", async () => {
  const r = rig();
  withPr(r, "proj#1", "PR_OPEN");
  r.github.addPr({ headRef: BRANCH, ...merged });
  await reconcileTick(r.deps);
  const before = r.snapshot();
  const posts = r.github.log.filter((l) => !l.startsWith("GET")).length;
  await reconcileTick(r.deps);
  assert.equal(r.snapshot(), before);
  assert.equal(r.github.log.filter((l) => !l.startsWith("GET")).length, posts, "no write to GitHub");
  r.cleanup();
});

test("crash after task.merged was written and before the transition: the next tick finishes it with ONE merged event", async () => {
  const r = rig();
  withPr(r, "proj#1", "AWAIT_HUMAN");
  r.github.addPr({ headRef: BRANCH, ...merged });
  r.store.appendEvent({ taskId: "proj#1", type: "task.merged", payload: { mergeSha: sha(9), prHeadSha: sha(2), builtOn: [], by: "human" } });
  await reconcileTick(r.deps);
  assert.equal(r.store.getTask("proj#1")?.status, "MERGED");
  assert.equal(r.store.listEvents("proj#1").filter((e) => e.type === "task.merged").length, 1);
  r.cleanup();
});

test("`by` is engine for the engine's own login and builtOn lists only unreverted merges of older versions", async () => {
  const r = rig();
  r.task("proj#1", "MERGED", { claimed: true });
  r.store.appendEvent({ taskId: "proj#1", type: "task.merged", payload: { mergeSha: sha(20), prHeadSha: sha(3), builtOn: [], by: "human" } });
  r.store.appendEvent({ taskId: "proj#1", type: "task.merged", payload: { mergeSha: sha(21), prHeadSha: sha(3), builtOn: [], by: "human" } });
  r.store.appendEvent({ taskId: "proj#1", type: "task.reverted", payload: { sha: sha(21) } });
  r.task("proj#1@v2", "PR_OPEN", { claimed: true, pr: 102 });
  r.github.addPr({ headRef: "kiln/proj-1-v2", ...merged, mergedBy: ENGINE });
  await reconcileTick(r.deps);
  const ev = r.store.listEvents("proj#1@v2").find((e) => e.type === "task.merged");
  assert.deepEqual(ev?.payload, { mergeSha: sha(9), prHeadSha: sha(2), builtOn: [sha(20)], by: "engine", acMismatch: true });
  r.cleanup();
});

test("a person closes the PR without a merge: CANCELLED; the engine's own close is not a person's", async () => {
  const r = rig();
  withPr(r, "proj#1", "AWAIT_HUMAN");
  r.github.addPr({ headRef: BRANCH, state: "closed", headSha: sha(2) });
  await reconcileTick(r.deps);
  assert.equal(r.store.getTask("proj#1")?.status, "CANCELLED");
  assert.deepEqual(transitions(r, "proj#1").slice(-1), ["pr-closed"]);
  const e = rig();
  withPr(e, "proj#1", "AWAIT_HUMAN");
  e.store.appendEvent({ taskId: "proj#1", type: "pr.close_requested", payload: { number: 101 } });
  e.github.addPr({ headRef: BRANCH, state: "closed", headSha: sha(2) });
  await reconcileTick(e.deps);
  assert.equal(e.store.getTask("proj#1")?.status, "AWAIT_HUMAN");
  r.cleanup();
  e.cleanup();
});

test("a push by hand: BLOCKED as head-diverged (policy) once; the same head is not reported again; a new head is", async () => {
  const r = rig();
  withPr(r, "proj#1", "PR_OPEN");
  const pr = r.github.addPr({ headRef: BRANCH, headSha: sha(5) });
  await reconcileTick(r.deps);
  const t = r.store.getTask("proj#1");
  assert.equal(t?.status, "BLOCKED");
  const last = r.store.listEvents("proj#1").filter((e) => e.type === "task.transition").at(-1)?.payload as Record<string, unknown>;
  assert.deepEqual({ event: last["event"], reason: last["reason"], fc: last["failure_class"], detail: last["detail"] }, { event: "head-diverged", reason: "head-diverged", fc: "policy", detail: sha(5) });
  await reconcileTick(r.deps); // the engine tells the ticket about the block once (blocked-duty.test.ts)
  const before = r.snapshot();
  await reconcileTick(r.deps);
  assert.equal(r.snapshot(), before, "the same foreign head is not reported twice");
  pr.headSha = sha(6);
  await reconcileTick(r.deps);
  assert.deepEqual(transitions(r, "proj#1").slice(-2), ["head-diverged", "head-diverged"]);
  r.cleanup();
});

test("a head the engine was pushing (pending) is ours: no block, and the push state is promoted", async () => {
  const r = rig();
  withPr(r, "proj#1", "PR_OPEN");
  r.store.beginPush(PROJECT, REF, sha(5));
  r.github.addPr({ headRef: BRANCH, headSha: sha(5) });
  await reconcileTick(r.deps);
  assert.equal(r.store.getTask("proj#1")?.status, "PR_OPEN");
  assert.deepEqual([r.store.getPushState(PROJECT, REF).pendingPushSha, r.store.getPushState(PROJECT, REF).lastPushedSha], [null, sha(5)]);
  r.cleanup();
});

test("a superseded v1 that a person merges stays CANCELLED and gets one event with superseded", async () => {
  const r = rig();
  r.task("proj#1", "PR_OPEN", { claimed: true, pr: 101 });
  r.store.beginPush(PROJECT, REF, sha(2));
  r.store.promotePush(PROJECT, REF);
  r.store.createVersion({ id: "proj#1@v2", project: PROJECT, maxRuns: 10, version: 2, ticketHash: "h", events: [] });
  const { step } = await import("../scheduler/testkit.ts");
  step(r.store, "proj#1", "ticket-edited", { everClaimed: true });
  r.github.addPr({ headRef: BRANCH, ...merged });
  await reconcileTick(r.deps);
  await reconcileTick(r.deps);
  assert.equal(r.store.getTask("proj#1")?.status, "CANCELLED");
  const ev = r.store.listEvents("proj#1").filter((e) => e.type === "task.merged");
  assert.deepEqual(ev.map((e) => e.payload), [{ mergeSha: sha(9), prHeadSha: sha(2), builtOn: [], by: "human", superseded: true }]);
  r.cleanup();
});

test("the repo constant of the fakes is the one the revert scan compares", () => {
  assert.equal(REPO, "acme/app");
});

test("an engine merge carries acVerifiedPatchId only when the merge commit's patch-id equals the verified one; otherwise acMismatch, one comment and one signal; a person's merge needs none", async () => {
  const cases: { name: string; verified: string | undefined; ofMerge: () => Promise<string | null>; by: string; want: string | undefined }[] = [
    { name: "equal", verified: sha(7), ofMerge: async () => sha(7), by: ENGINE, want: sha(7) },
    { name: "different", verified: sha(7), ofMerge: async () => sha(8), by: ENGINE, want: undefined },
    { name: "unknown on base", verified: sha(7), ofMerge: async () => null, by: ENGINE, want: undefined },
    { name: "read throws", verified: sha(7), ofMerge: async () => { throw new Error("git down"); }, by: ENGINE, want: undefined },
    { name: "nothing was verified", verified: undefined, ofMerge: async () => sha(7), by: ENGINE, want: undefined },
    { name: "a person merged", verified: sha(7), ofMerge: async () => sha(8), by: "alice", want: undefined },
  ];
  for (const c of cases) {
    const r = rig({ patchIds: { verified: () => c.verified, ofMerge: c.ofMerge } });
    withPr(r, "proj#1", "AWAIT_HUMAN");
    r.github.addPr({ headRef: BRANCH, ...merged, mergedBy: c.by });
    await reconcileTick(r.deps);
    await reconcileTick(r.deps);
    const p = r.store.listEvents("proj#1").find((e) => e.type === "task.merged")?.payload as { acVerifiedPatchId?: string; acMismatch?: boolean } | undefined;
    assert.equal(p?.acVerifiedPatchId, c.want, c.name);
    const flagged = c.by === ENGINE && c.want === undefined;
    assert.equal(p?.acMismatch, flagged ? true : undefined, `${c.name}: flag`);
    assert.deepEqual(r.signals.filter((s) => s.kind === "ac-mismatch").length, flagged ? 1 : 0, `${c.name}: one signal, ever`);
    assert.equal(r.log.filter((l) => l.startsWith("ticket.comment")).length, flagged ? 1 : 0, `${c.name}: one comment, ever`);
    assert.equal(r.store.getTask("proj#1")?.status, "MERGED", `${c.name}: the state still moves`);
    r.cleanup();
  }
});
