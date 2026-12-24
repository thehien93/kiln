import assert from "node:assert/strict";
import { test } from "node:test";
import { PrError } from "./errors.ts";
import { syncPr } from "./sync.ts";
import type { SyncTask } from "./sync.ts";
import { ENGINE, FakeGithub, REPO, sha } from "./test-fixtures.ts";

const BRANCH = "kiln/wedding-invite-142";
const LIST = `GET /repos/${REPO}/pulls?head=acme%3Akiln%2Fwedding-invite-142&state=all&per_page=100`;
const PUSHED = sha(1);
const task = (over: Partial<SyncTask> = {}): SyncTask => ({ state: "PR_OPEN", branch: BRANCH, lastPushedSha: PUSHED, verifiedSha: undefined, superseded: false, engineClosed: false, builtOn: [], ...over });
const sync = (fake: FakeGithub, t: SyncTask) => syncPr({ client: fake.client(), task: t });

const NON_TERMINAL = ["QUEUED", "PREPARING", "RUNNING", "VERIFYING", "EVALUATING", "PR_OPEN", "AWAIT_HUMAN", "MERGE_QUEUED", "BLOCKED"];
const merge = { state: "closed" as const, mergedAt: "2026-12-01T00:00:00Z", mergeSha: sha(9), mergedBy: "alice", headSha: sha(2) };

test("a person merges the PR: task.merged with mergeSha, prHeadSha, builtOn and by, in every non-terminal state, BLOCKED too", async () => {
  for (const state of NON_TERMINAL) {
    const fake = new FakeGithub();
    const pr = fake.addPr({ headRef: BRANCH, ...merge });
    const d = await sync(fake, task({ state, builtOn: [sha(20), sha(21)] }));
    assert.ok(d.kind === "merged", state);
    assert.deepEqual(d.event, { type: "task.merged", payload: { mergeSha: sha(9), prHeadSha: sha(2), builtOn: [sha(20), sha(21)], by: "human" } }, state);
    assert.equal(d.to, "MERGED");
    assert.equal(d.stopRun, true);
    assert.deepEqual(fake.log, [LIST, `GET /repos/${REPO}/pulls/${pr.number}`], state);
    assert.deepEqual(d.foreignPush, { headSha: sha(2), lastPushedSha: PUSHED }, "the merged head is not what the engine pushed");
  }
});

test("`by` is engine only for the engine's own login", async () => {
  for (const [login, by] of [["kiln[bot]", "engine"], ["alice", "human"], ["Kiln[bot]", "human"], ["kiln[bot]x", "human"]] as const) {
    const fake = new FakeGithub();
    fake.addPr({ headRef: BRANCH, ...merge, mergedBy: login });
    const d = await sync(fake, task());
    assert.ok(d.kind === "merged" && d.event.payload.by === by, login);
  }
  const fake = new FakeGithub();
  fake.addPr({ headRef: BRANCH, ...merge, mergedBy: null });
  const d = await sync(fake, task());
  assert.ok(d.kind === "merged" && d.event.payload.by === "human", "an unknown merger is a person");
});

test("a merge whose head is the pushed head reports no foreign push", async () => {
  const fake = new FakeGithub();
  fake.addPr({ headRef: BRANCH, ...merge, headSha: PUSHED });
  const d = await sync(fake, task());
  assert.ok(d.kind === "merged" && d.foreignPush === undefined);
});

test("a superseded version that a person merges stays CANCELLED and the event says superseded", async () => {
  const fake = new FakeGithub();
  fake.addPr({ headRef: BRANCH, ...merge });
  const d = await sync(fake, task({ state: "CANCELLED", superseded: true, builtOn: [sha(30)] }));
  assert.ok(d.kind === "merged");
  assert.equal(d.to, "CANCELLED");
  assert.deepEqual(d.event.payload, { mergeSha: sha(9), prHeadSha: sha(2), builtOn: [sha(30)], by: "human", superseded: true });
});

test("a cancelled task that is not superseded, and a settled one, ignore a merge", async () => {
  for (const t of [task({ state: "CANCELLED", superseded: false }), ...["MERGED", "LEARNING", "DONE", "REVERTED"].map((state) => task({ state }))]) {
    const fake = new FakeGithub();
    fake.addPr({ headRef: BRANCH, ...merge });
    assert.equal((await sync(fake, t)).kind, "none", t.state);
    assert.deepEqual(fake.log, [LIST], "no read of the PR either");
  }
});

test("a person closes the PR without merging: CANCELLED, in every non-terminal state, BLOCKED too", async () => {
  for (const state of NON_TERMINAL) {
    const fake = new FakeGithub();
    fake.addPr({ headRef: BRANCH, state: "closed", headSha: PUSHED });
    const d = await sync(fake, task({ state }));
    assert.ok(d.kind === "closed", state);
    assert.deepEqual(d.transition, { event: "pr-closed-by-human", to: "CANCELLED", reason: "pr_closed" });
    assert.equal(d.stopRun, true);
    assert.deepEqual(fake.log, [LIST]);
  }
});

test("a PR the engine closed itself is not a person's close, and a task already settled ignores a close", async () => {
  const fake = new FakeGithub();
  fake.addPr({ headRef: BRANCH, state: "closed" });
  assert.equal((await sync(fake, task({ engineClosed: true }))).kind, "none");
  for (const state of ["CANCELLED", "MERGED", "DONE", "LEARNING", "REVERTED"]) assert.equal((await sync(fake, task({ state }))).kind, "none", state);
});

test("a head on GitHub that is not the last pushed SHA is a foreign push (BLOCKED), with and without a PR", async () => {
  const withPr = new FakeGithub();
  withPr.addPr({ headRef: BRANCH, headSha: sha(77) });
  const a = await sync(withPr, task());
  assert.ok(a.kind === "foreign-push");
  assert.deepEqual(a.foreignPush, { headSha: sha(77), lastPushedSha: PUSHED });
  assert.deepEqual(a.transition, { event: "foreign-push", to: "BLOCKED", reason: "foreign_push", failure_class: "policy" });
  assert.deepEqual(withPr.log, [LIST]);

  const noPr = new FakeGithub();
  noPr.branches.set(BRANCH, sha(78));
  const b = await sync(noPr, task({ state: "RUNNING" }));
  assert.ok(b.kind === "foreign-push" && b.foreignPush.headSha === sha(78));
  assert.deepEqual(noPr.log, [LIST, `GET /repos/${REPO}/git/ref/heads/kiln/wedding-invite-142`]);
});

test("no foreign push when the head is ours, before the first push, when it was reported already, or when the task is settled", async () => {
  const ours = new FakeGithub();
  ours.addPr({ headRef: BRANCH, headSha: PUSHED });
  assert.equal((await sync(ours, task())).kind, "none");
  const never = new FakeGithub();
  never.addPr({ headRef: BRANCH, headSha: sha(5) });
  assert.equal((await sync(never, task({ lastPushedSha: undefined }))).kind, "none");
  const told = new FakeGithub();
  told.addPr({ headRef: BRANCH, headSha: sha(5) });
  assert.equal((await sync(told, task({ reportedForeignSha: sha(5) }))).kind, "none");
  assert.equal((await sync(told, task({ reportedForeignSha: sha(6) }))).kind, "foreign-push", "a new foreign head is reported again");
  for (const state of ["CANCELLED", "MERGED", "DONE"]) assert.equal((await sync(told, task({ state }))).kind, "none", state);
  const gone = new FakeGithub();
  assert.equal((await sync(gone, task())).kind, "none", "no PR and no branch");
  const goneSettled = new FakeGithub();
  goneSettled.branches.set(BRANCH, sha(4));
  assert.equal((await sync(goneSettled, task({ state: "DONE" }))).kind, "none");
  assert.deepEqual(goneSettled.log, [LIST], "a settled task does not read the branch");
});

test("a merge wins over a close and a foreign push; a close wins over a foreign push", async () => {
  const both = new FakeGithub();
  both.addPr({ headRef: BRANCH, ...merge, headSha: sha(55) });
  assert.equal((await sync(both, task())).kind, "merged");
  const closed = new FakeGithub();
  closed.addPr({ headRef: BRANCH, state: "closed", headSha: sha(55) });
  assert.equal((await sync(closed, task())).kind, "closed");
});

test("before a branch exists (INTAKE, NEEDS_CLARIFICATION) nothing is asked of GitHub", async () => {
  for (const state of ["INTAKE", "NEEDS_CLARIFICATION"]) {
    const fake = new FakeGithub();
    assert.equal((await sync(fake, task({ state }))).kind, "none");
    assert.deepEqual(fake.log, []);
  }
});

test("a fork's PR with the task's branch name is never read as ours: its merge or close changes nothing", async () => {
  const fake = new FakeGithub();
  fake.addPr({ headRef: BRANCH, headRepo: "mallory/app", ...merge });
  fake.addPr({ headRef: BRANCH, headRepo: "mallory/app", state: "closed" });
  assert.equal((await sync(fake, task())).kind, "none");
});

test("two PRs for the key are refused; a merged answer without a merge commit is a bad answer; bad arguments are refused", async () => {
  const two = new FakeGithub();
  two.addPr({ headRef: BRANCH });
  two.addPr({ headRef: BRANCH, state: "closed" });
  await assert.rejects(sync(two, task()), (e: unknown) => e instanceof PrError && e.code === "AMBIGUOUS_PR");
  const nosha = new FakeGithub();
  nosha.addPr({ headRef: BRANCH, ...merge, mergeSha: null });
  await assert.rejects(sync(nosha, task()), (e: unknown) => e instanceof PrError && e.code === "BAD_ANSWER");
  const fake = new FakeGithub();
  for (const bad of [task({ branch: "main" }), task({ lastPushedSha: "abc" }), task({ builtOn: ["abc"] }), task({ builtOn: Array.from({ length: 101 }, (_, i) => sha(i + 1)) })]) {
    await assert.rejects(sync(fake, bad), (e: unknown) => e instanceof PrError && e.code === "BAD_ARGUMENT");
  }
  assert.deepEqual(fake.log, []);
  await assert.doesNotReject(sync(fake, task({ builtOn: Array.from({ length: 100 }, (_, i) => sha(i + 1)) })));
});

test("sync decides and returns data: it makes no write call", async () => {
  for (const over of [merge, { state: "closed" as const }, { headSha: sha(70) }]) {
    const fake = new FakeGithub();
    fake.addPr({ headRef: BRANCH, ...over });
    await sync(fake, task());
    assert.equal(fake.log.filter((l) => !l.startsWith("GET")).length, 0);
  }
});

test("the engine's own head differs from what the verdict covers: head-diverged, not a transition", async () => {
  const fake = new FakeGithub();
  fake.addPr({ headRef: BRANCH, headSha: PUSHED });
  const d = await sync(fake, task({ verifiedSha: sha(8) }));
  assert.ok(d.kind === "head-diverged");
  assert.deepEqual([d.headSha, d.verifiedSha], [PUSHED, sha(8)]);
  assert.equal((await sync(fake, task({ verifiedSha: PUSHED }))).kind, "none", "the verified head is fine");
  assert.equal((await sync(fake, task({ verifiedSha: undefined }))).kind, "none", "no verdict yet");
  const foreignHead = new FakeGithub();
  foreignHead.addPr({ headRef: BRANCH, headSha: sha(77) });
  assert.equal((await sync(foreignHead, task({ verifiedSha: sha(8) }))).kind, "foreign-push", "a foreign push comes first");
  await assert.rejects(sync(fake, task({ verifiedSha: "abc" })), (e: unknown) => e instanceof PrError && e.code === "BAD_ARGUMENT");
});

test("a merge by the engine's own login is by engine, and the logins come from the client", async () => {
  const fake = new FakeGithub();
  fake.addPr({ headRef: BRANCH, ...merge, mergedBy: ENGINE });
  const d = await sync(fake, task());
  assert.ok(d.kind === "merged" && d.event.payload.by === "engine");
});

test("a person's merge of the task branch into ANOTHER base is not the task's merge, whoever opened the PR", async () => {
  for (const state of NON_TERMINAL) {
    const fake = new FakeGithub();
    fake.addPr({ headRef: BRANCH, ...merge, baseRef: "release", author: "mallory" });
    const d = await sync(fake, task({ state }));
    assert.equal(d.kind, "none", state);
    const own = new FakeGithub();
    own.addPr({ headRef: BRANCH, ...merge, baseRef: "release" });
    assert.equal((await sync(own, task({ state }))).kind, "none", `${state}: the engine's own PR into another base`);
  }
  const ok = new FakeGithub();
  ok.addPr({ headRef: BRANCH, ...merge });
  assert.equal((await sync(ok, task())).kind, "merged", "control: a merge into the base branch counts");
});
