import assert from "node:assert/strict";
import { test } from "node:test";
import { rig } from "./testkit.ts";
import { HEAD, finished, graphql, idOf, status, transitions } from "./ready-kit.ts";
import { MAX_READY_PER_TICK } from "./ready-duty.ts";
import { reconcileTick } from "./tick.ts";

// Spec 4.2: PR_OPEN, a person is needed -> AWAIT_HUMAN, and the PR goes from draft to ready for review. Order of the effects: (1) the PR is marked ready
// on GitHub (harmless twice, nothing at all when it is not a draft), (2) the transition `needs-human`, under the lock of the task (the tick holds it).
// A kill between the two leaves a ready PR and a task in PR_OPEN: the next tick does (2) only.

test("a finished PR becomes ready for review and its task waits for a person: one write to GitHub, one transition, and a second tick changes nothing", async () => {
  const r = rig();
  const { pr } = finished(r, 1);
  const rep = await reconcileTick(r.deps);
  assert.equal(pr.draft, false);
  assert.equal(status(r, 1), "AWAIT_HUMAN");
  assert.deepEqual(rep.applied, [{ taskId: idOf(1), event: "needs-human", to: "AWAIT_HUMAN" }]);
  assert.equal(graphql(r), 1);
  const before = r.snapshot();
  await reconcileTick(r.deps);
  assert.equal(r.snapshot(), before);
  assert.equal(graphql(r), 1, "no second write");
  r.cleanup();
});

test("kill between the two effects: the PR is ready and the task is still PR_OPEN; the next tick makes the transition and writes nothing to GitHub", async () => {
  const r = rig();
  finished(r, 1, { draft: false });
  await reconcileTick(r.deps);
  assert.equal(status(r, 1), "AWAIT_HUMAN");
  assert.equal(graphql(r), 0);
  r.cleanup();
});

test("kill before the first effect or a write that failed: nothing changed, the next tick does both", async () => {
  const r = rig();
  const { pr } = finished(r, 1);
  r.state.fetchFault = (url) => (url.endsWith("/graphql") ? new Response("{}", { status: 502 }) : undefined);
  await reconcileTick(r.deps);
  assert.equal(status(r, 1), "PR_OPEN", "the transition is never made before the PR is ready");
  assert.equal(pr.draft, true);
  r.state.fetchFault = undefined;
  for (let i = 0; i < 8 && status(r, 1) !== "AWAIT_HUMAN"; i++) await reconcileTick(r.deps);
  assert.equal(status(r, 1), "AWAIT_HUMAN");
  assert.equal(pr.draft, false);
  r.cleanup();
});

test("a person who marked the PR ready already is no error and no write", async () => {
  const r = rig();
  finished(r, 1, { draft: false });
  const rep = await reconcileTick(r.deps);
  assert.deepEqual(rep.findings, []);
  assert.equal(graphql(r), 0);
  assert.deepEqual(transitions(r, 1).slice(-1), ["needs-human"]);
  r.cleanup();
});

test("a person who turns the PR back into a draft starts no loop of writes: the task is AWAIT_HUMAN and stays", async () => {
  const r = rig();
  const { pr } = finished(r, 1);
  await reconcileTick(r.deps);
  pr.draft = true;
  const before = r.snapshot();
  for (let i = 0; i < 5; i++) await reconcileTick(r.deps);
  assert.equal(graphql(r), 1, "the engine marked it ready once and never again");
  assert.equal(pr.draft, true);
  assert.equal(r.snapshot(), before);
  r.cleanup();
});

// Each condition of the spec alone: the task is not moved and the PR is not touched.
const NOT_YET: [string, Parameters<typeof finished>[2]][] = [
  ["Finalize has not recorded the link to the ticket", { linked: false }],
  ["Finalize has not finished (no task.completed)", { completed: false }],
  ["the head of the PR is not the head the evaluator accepted", { prHead: "a".repeat(40), pushedHead: "a".repeat(40) }],
  ["the head the engine pushed is not the head of the PR", { pushedHead: "b".repeat(40) }],
  ["the PR is not the engine's (a stranger's)", { author: "mallory" }],
  ["the PR is closed", { state: "closed" }],
];
for (const [name, over] of NOT_YET) {
  test(`not before it is time: ${name}`, async () => {
    const r = rig();
    const { pr } = finished(r, 1, over);
    await reconcileTick(r.deps);
    assert.ok(["PR_OPEN", "BLOCKED", "CANCELLED"].includes(status(r, 1) ?? ""), String(status(r, 1)));
    assert.deepEqual(transitions(r, 1).filter((e) => e === "needs-human"), []);
    assert.equal(graphql(r), 0);
    assert.equal(pr.draft, true);
    r.cleanup();
  });
}

test("a second cycle: an old task.completed (before the newest accept) does not count; the new Finalize does", async () => {
  const r = rig();
  const { pr, id } = finished(r, 1, { draft: false });
  await reconcileTick(r.deps);
  assert.equal(status(r, 1), "AWAIT_HUMAN");
  // the person asked for changes: back through the loop to a new accept at a new head
  const { step } = await import("../scheduler/testkit.ts");
  step(r.store, id, "changes-requested", { everClaimed: true });
  for (const [e, c] of [["claim", { depsSatisfied: true }], ["setup-ok", { skipsPlan: true }], ["done", {}], ["verify-pass", {}], ["accept", {}]] as const) step(r.store, id, e, c);
  const head2 = "c".repeat(40);
  r.store.beginPush("proj", "refs/heads/kiln/proj-1", head2);
  r.store.promotePush("proj", "refs/heads/kiln/proj-1");
  pr.headSha = head2;
  r.store.appendEvent({ taskId: id, type: "eval.findings", payload: { decision: "accept", headSha: head2, text: "ok" } });
  await reconcileTick(r.deps);
  assert.equal(status(r, 1), "PR_OPEN", "Finalize of the second cycle has not finished: the old completion is not this one's");
  r.store.appendEvent({ taskId: id, type: "task.completed", payload: { reason: "complete", detail: "d" } });
  await reconcileTick(r.deps);
  assert.equal(status(r, 1), "AWAIT_HUMAN");
  assert.equal(graphql(r), 0, "the PR was ready already: nothing to write");
  r.cleanup();
});

test("a head that was reported as foreign before (so the PR phase is quiet about it) is still not the head the engine pushed: nothing is marked ready", async () => {
  const r = rig();
  const { pr } = finished(r, 1, { pushedHead: "b".repeat(40), reportedForeign: HEAD });
  await reconcileTick(r.deps);
  assert.equal(status(r, 1), "PR_OPEN");
  assert.equal(graphql(r), 0);
  assert.equal(pr.draft, true);
  r.cleanup();
});

test("a PR the engine itself closed (a cancel in flight) is not marked ready", async () => {
  const r = rig();
  const { pr, id } = finished(r, 1, { state: "closed" });
  r.store.appendEvent({ taskId: id, type: "pr.close_requested", payload: { number: pr.number } });
  await reconcileTick(r.deps);
  assert.equal(status(r, 1), "PR_OPEN");
  assert.equal(graphql(r), 0);
  assert.equal(pr.draft, true);
  r.cleanup();
});

// Lesson AU: one bad item never stops the others, and a long list is walked, not refused.
test("one PR that cannot be marked ready (not the engine's) at the first place, and more healthy tasks than one tick takes: all healthy ones follow, the bad one is told once and tried with a backoff", async () => {
  const r = rig();
  finished(r, 1, { author: "mallory" });
  for (let n = 2; n <= 31; n++) finished(r, n);
  const tries = new Map<number, number>();
  const own = r.deps.prs.own.bind(r.deps.prs);
  r.deps.prs.own = (pr, branch) => { tries.set(pr.number, (tries.get(pr.number) ?? 0) + 1); return own(pr, branch); };
  const healthy = (): string[] => Array.from({ length: 30 }, (_, k) => String(status(r, k + 2)));
  await reconcileTick(r.deps);
  assert.equal(healthy().filter((s) => s === "AWAIT_HUMAN").length, MAX_READY_PER_TICK - 1, "one tick takes at most 25 PRs, the bad one among them");
  for (let i = 0; i < 5; i++) await reconcileTick(r.deps);
  assert.deepEqual([...new Set(healthy())], ["AWAIT_HUMAN"]);
  assert.equal(status(r, 1), "PR_OPEN");
  assert.equal(r.findings.filter((f) => f.taskId === idOf(1) && f.code === "NOT_OWNED").length, 1, "told once, not every tick");
  assert.ok((tries.get(r.github.prs[0]!.number) ?? 0) <= 2, `the bad PR is tried with a backoff, not every tick: ${tries.get(r.github.prs[0]!.number)}`);
  r.cleanup();
});

test("GitHub is down for the writes: one request per tick, not one per task; when it is back every task follows", async () => {
  const r = rig();
  for (let n = 1; n <= 12; n++) finished(r, n);
  let asked = 0;
  r.state.fetchFault = (url) => (url.endsWith("/graphql") ? (asked++, new Response("{}", { status: 503 })) : undefined);
  await reconcileTick(r.deps);
  assert.equal(asked, 1, "the outage ended the duty for this tick: one request, not one per task");
  r.state.fetchFault = undefined;
  for (let i = 0; i < 400 && Array.from({ length: 12 }, (_, k) => status(r, k + 1)).some((s) => s !== "AWAIT_HUMAN"); i++) await reconcileTick(r.deps);
  assert.deepEqual([...new Set(Array.from({ length: 12 }, (_, k) => status(r, k + 1)))], ["AWAIT_HUMAN"]);
  r.cleanup();
});

test("old tasks that were PR_OPEN at the upgrade follow once: one request each", async () => {
  const r = rig();
  for (let n = 1; n <= 5; n++) finished(r, n);
  for (let i = 0; i < 4; i++) await reconcileTick(r.deps);
  assert.equal(graphql(r), 5);
  assert.deepEqual([...new Set(Array.from({ length: 5 }, (_, k) => status(r, k + 1)))], ["AWAIT_HUMAN"]);
  r.cleanup();
});
