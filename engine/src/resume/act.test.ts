import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { manualClock, step } from "../scheduler/testkit.ts";
import { HEAD_ADOPTED_EVENT } from "../state/index.ts";
import { BUDGET_REFILL_EVENT, Store } from "../store/index.ts";
import { abandonTask, inspectBlocked, resumeTask } from "./act.ts";
import type { Resumed } from "./act.ts";
import { ANSWERS_EVENT } from "./answers.ts";

const dir = mkdtempSync(join(tmpdir(), "kiln-resume-act-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const LIMITS = { maxAttempts: 3, maxInfra: 3, maxMergeLaps: 3 };
const REF = "refs/heads/kiln/site-1";
const SHA = "a".repeat(40);
let n = 0;

const TO_RUNNING: [string, object?][] = [["readiness-ok"], ["claim", { depsSatisfied: true }], ["setup-ok", { skipsPlan: true }]];
const TO_PR: [string, object?][] = [...TO_RUNNING, ["done"], ["verify-pass"], ["accept"]];
const TO_AWAIT: [string, object?][] = [...TO_PR, ["needs-human"]];
const TO_MERGE: [string, object?][] = [...TO_PR, ["needs-human"], ["review-allows"]];

/** A store with one task that went along `path` and is then blocked by `block` (the engine's own events, never a raw write). */
function blockedTask(path: [string, object?][], block: [string, object?], maxRuns = 10): { store: Store; id: string } {
  const store = Store.open(join(dir, `db-${n++}.sqlite`), { clock: manualClock().now });
  store.createTask({ id: "site#1", project: "site", maxRuns });
  for (const [name, ctx] of path) step(store, "site#1", name, ctx ?? {});
  step(store, "site#1", block[0], block[1] ?? {});
  assert.equal(store.getTask("site#1")!.status, "BLOCKED");
  return { store, id: "site#1" };
}
const act = (store: Store, id: string, extra: Partial<Parameters<typeof resumeTask>[0]> = {}) => {
  const lock = store.acquireTaskLock(id);
  try { return resumeTask({ store, taskId: id, lock, limits: LIMITS, redact: (t) => t, ...extra }); } finally { store.releaseTaskLock(lock); }
};
const resumed = (r: ReturnType<typeof act>): Resumed => { assert.equal(r.kind, "resumed", JSON.stringify(r)); return r as Resumed; };
const count = (store: Store, type: string): number => store.listEvents("site#1").filter((e) => e.type === type).length;

const REASONS: [string, [string, object?][], [string, object?], string][] = [
  ["the agent said blocked", TO_RUNNING, ["blocked"], "QUEUED"],
  ["a policy violation of the run", TO_RUNNING, ["policy-violation"], "QUEUED"],
  ["the tests failed too often", [...TO_RUNNING, ["done"]], ["limit-check", { budgetExhausted: true }], "QUEUED"],
  ["a dependency left unsatisfiable after the PR", TO_PR, ["deps-unsatisfied"], "PR_OPEN"],
  ["a dependency left unsatisfiable while the PR waits for a person (#216)", TO_AWAIT, ["deps-unsatisfied"], "PR_OPEN"],
  ["a dependency left unsatisfiable in the merge queue", TO_MERGE, ["deps-unsatisfied"], "PR_OPEN"],
];
for (const [name, path, block, to] of REASONS) {
  test(`criterion 1 and 2: resume works for a block by ${name}, and goes to ${to}`, () => {
    const { store, id } = blockedTask(path, block);
    const r = resumed(act(store, id));
    assert.equal(r.to, to);
    assert.equal(store.getTask(id)!.status, to);
    const ev = store.listEvents(id).filter((e) => e.type === "task.transition").at(-1)!;
    assert.equal((ev.payload as { event: string }).event, "resume");
    store.close();
  });
}

test("criterion 2: a task blocked before the PR gets the same: counters reset, +50% max_runs once, one refill, a second call changes nothing", () => {
  const { store, id } = blockedTask(TO_RUNNING, ["policy-violation"], 10);
  const r = resumed(act(store, id));
  assert.equal(r.maxRuns, 15, "10 + 50%");
  assert.equal(store.getTask(id)!.maxRuns, 15);
  assert.equal(count(store, BUDGET_REFILL_EVENT), 1);
  assert.equal(act(store, id).kind, "refused", "a second call is refused: the task is not blocked any more");
  assert.deepEqual([store.getTask(id)!.maxRuns, count(store, BUDGET_REFILL_EVENT)], [15, 1]);
  store.close();
});

test("criterion 2: counters reset, max_runs gets +50% once, the budget is refilled once, a second call changes nothing", () => {
  const { store, id } = blockedTask([...TO_MERGE, ["merge-lap"], ["merge-lap"]], ["deps-unsatisfied"], 10);
  assert.equal(store.getTask(id)!.mergeLaps, 2);
  const r = resumed(act(store, id));
  const after = store.getTask(id)!;
  assert.deepEqual([after.attempts, after.infra, after.mergeLaps], [0, 0, 0]);
  assert.equal(after.maxRuns, 15, "10 + 50%");
  assert.equal(r.maxRuns, 15);
  assert.equal(count(store, BUDGET_REFILL_EVENT), 1);
  const events = store.listEvents(id).length;
  const again = act(store, id);
  assert.equal(again.kind, "refused");
  assert.equal((again as { code: string }).code, "not-blocked");
  assert.equal(store.listEvents(id).length, events, "the second call wrote nothing");
  assert.equal(store.getTask(id)!.maxRuns, 15, "no second bonus");
  store.close();
});

test("criterion 2: a block with counters raised by the run resets them (infra and attempts)", () => {
  const store = Store.open(join(dir, `db-${n++}.sqlite`), { clock: manualClock().now });
  store.createTask({ id: "site#1", project: "site", maxRuns: 10 });
  for (const [name, ctx] of TO_RUNNING) step(store, "site#1", name, ctx ?? {});
  step(store, "site#1", "crash");
  step(store, "site#1", "crash");
  assert.equal(store.getTask("site#1")!.infra, 2);
  step(store, "site#1", "policy-violation");
  resumed(act(store, "site#1"));
  const t = store.getTask("site#1")!;
  assert.deepEqual([t.attempts, t.infra, t.mergeLaps], [0, 0, 0]);
  store.close();
});

test("criterion 1: refuses, with a reason and no change, a task that is not blocked and an unknown id", () => {
  const store = Store.open(join(dir, `db-${n++}.sqlite`), { clock: manualClock().now });
  store.createTask({ id: "site#1", project: "site", maxRuns: 10 });
  step(store, "site#1", "readiness-ok");
  const events = store.listEvents("site#1").length;
  const notBlocked = act(store, "site#1");
  assert.deepEqual([notBlocked.kind, (notBlocked as { code: string }).code], ["refused", "not-blocked"]);
  assert.match((notBlocked as { message: string }).message, /QUEUED, not BLOCKED/);
  const unknown = act(store, "site#9");
  assert.deepEqual([unknown.kind, (unknown as { code: string }).code], ["refused", "unknown-task"]);
  assert.equal(store.listEvents("site#1").length, events);
  assert.equal(store.getTask("site#1")!.status, "QUEUED");
  store.close();
});

test("criterion 1: a task whose lease is live is refused (a worker has not let go of it)", () => {
  const { store, id } = blockedTask(TO_RUNNING, ["policy-violation"]);
  const task = store.getTask(id)!;
  const live = { ...task, leaseOwner: "worker-1", leaseUntil: "2999-01-01T00:00:00.000Z" };
  const r = inspectBlocked({ getTask: () => live, listEvents: (i: string) => store.listEvents(i) }, id, new Date().toISOString());
  assert.equal("kind" in r && r.code, "lease-live");
  const lapsed = inspectBlocked({ getTask: () => ({ ...live, leaseUntil: "2000-01-01T00:00:00.000Z" }), listEvents: (i: string) => store.listEvents(i) }, id, new Date().toISOString());
  assert.equal("kind" in lapsed, false, "an ended lease does not hold the task");
  store.close();
});

test("criterion 3: a head block needs the head, takes it as the expected SHA, voids earlier verdicts through one marker, and goes to verify", () => {
  const { store, id } = blockedTask(TO_PR, ["head-diverged"]);
  const without = act(store, id);
  assert.deepEqual([without.kind, (without as { code: string }).code], ["refused", "head-needed"]);
  assert.equal(store.getTask(id)!.status, "BLOCKED", "nothing changed");
  const r = resumed(act(store, id, { adoption: { project: "site", ref: REF, sha: SHA } }));
  assert.equal([r.to, r.adopted].join(), "QUEUED,true");
  assert.equal(store.getPushState("site", REF).lastPushedSha, SHA);
  assert.deepEqual(store.listEvents(id).filter((e) => e.type === HEAD_ADOPTED_EVENT).map((e) => e.payload), [{ sha: SHA }]);
  assert.equal(store.getTask(id)!.resumeStage, "verify");
  assert.equal(count(store, BUDGET_REFILL_EVENT), 0, "the row of the head refills nothing (spec: no counter reset)");
  store.close();
});

test("criterion 3: a head is refused when the block is not about the head", () => {
  const { store, id } = blockedTask(TO_RUNNING, ["policy-violation"]);
  const r = act(store, id, { adoption: { project: "site", ref: REF, sha: SHA } });
  assert.deepEqual([r.kind, (r as { code: string }).code], ["refused", "head-unexpected"]);
  assert.equal(store.getPushState("site", REF).lastPushedSha, null);
  store.close();
});

test("a branch that is gone is adopted as nothing (the next push uses the empty lease)", () => {
  const { store, id } = blockedTask(TO_PR, ["head-diverged"]);
  store.adoptRemote("site", REF, "b".repeat(40));
  resumed(act(store, id, { adoption: { project: "site", ref: REF, sha: null } }));
  assert.equal(store.getPushState("site", REF).lastPushedSha, null);
  store.close();
});

test("the effects are ONE transaction: a failure while the answers are written leaves the task blocked with nothing else written", () => {
  const { store, id } = blockedTask(TO_PR, ["head-diverged"]);
  store.adoptRemote("site", REF, "c".repeat(40));
  const events = store.listEvents(id).length;
  const poisoned = { anchorId: 1, items: [{ id: 1n as unknown as number, login: "maint", text: "x" }], notWriters: 0, unchecked: 0, cut: false, truncated: false };
  assert.throws(() => act(store, id, { adoption: { project: "site", ref: REF, sha: SHA }, answers: poisoned }));
  assert.equal(store.getTask(id)!.status, "BLOCKED");
  assert.equal(store.listEvents(id).length, events, "no event of the act survived");
  assert.equal(store.getPushState("site", REF).lastPushedSha, "c".repeat(40), "the expected SHA did not move");
  store.close();
});

test("criterion 4: the answers are stored with the act, once", () => {
  const { store, id } = blockedTask(TO_RUNNING, ["blocked"]);
  const batch = { anchorId: 5, items: [{ id: 6, login: "maint", text: "use the other table" }], notWriters: 0, unchecked: 0, cut: false, truncated: false };
  assert.equal(resumed(act(store, id, { answers: batch })).answers, 1);
  assert.deepEqual(store.listEvents(id).filter((e) => e.type === ANSWERS_EVENT).map((e) => (e.payload as { items: unknown[] }).items.length), [1]);
  store.close();
});

test("criterion 5: abandon ends a blocked task as CANCELLED through the table, once, and refuses what is not blocked", () => {
  const { store, id } = blockedTask(TO_PR, ["deps-unsatisfied"]);
  const lock = store.acquireTaskLock(id);
  const input = { store, taskId: id, lock, limits: LIMITS, redact: (t: string) => t };
  const r = abandonTask(input);
  assert.deepEqual([r.kind, (r as { to: string }).to], ["abandoned", "CANCELLED"]);
  const last = store.listEvents(id).filter((e) => e.type === "task.transition").at(-1)!.payload as { event: string; to: string };
  assert.deepEqual([last.event, last.to], ["abandon", "CANCELLED"]);
  const again = abandonTask(input);
  assert.deepEqual([again.kind, (again as { code: string }).code], ["refused", "not-blocked"]);
  store.releaseTaskLock(lock);
  store.close();
});

test("the act needs the task lock: a lost lock stops the write", () => {
  const { store, id } = blockedTask(TO_RUNNING, ["blocked"]);
  const lock = store.acquireTaskLock(id);
  store.releaseTaskLock(lock);
  assert.throws(() => resumeTask({ store, taskId: id, lock, limits: LIMITS, redact: (t) => t }), /lock/);
  assert.equal(store.getTask(id)!.status, "BLOCKED");
  store.close();
});
