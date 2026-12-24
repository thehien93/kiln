import assert from "node:assert/strict";
import { test } from "node:test";
import { step as moveTask } from "../scheduler/testkit.ts";
import { reserveWithBudget } from "../budget/gate.ts";
import { resolveLimits } from "../contract/index.ts";
import { taskIdOf } from "../intake/index.ts";
import { EVENTS } from "../state/index.ts";
import { PROPOSED_EVENT, tableEvent } from "./events.ts";
import { intakeTaskId } from "./ids.ts";
import { step } from "./step.ts";
import { factsOf } from "./facts.ts";
import { openRead, rig, sha } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";

test("every event name that pr/ and intake/ propose maps to an event of the state table", () => {
  for (const [proposed, target] of Object.entries(PROPOSED_EVENT)) assert.ok((EVENTS as readonly string[]).includes(target), `${proposed} -> ${target}`);
  assert.equal(tableEvent("pr-closed-by-human"), "pr-closed");
  assert.equal(tableEvent("foreign-push"), "head-diverged");
  assert.equal(tableEvent("ticket-updated"), "ticket-edited");
  assert.throws(() => tableEvent("made-up"), TypeError);
});

test("a version id is the one intake makes", () => {
  for (const v of [1, 2, 7]) assert.equal(intakeTaskId("proj#42", v), taskIdOf("proj", "42", v));
  assert.equal(intakeTaskId("proj#42@v2", 3), "proj#42@v3");
});

test("a task whose lock is held is skipped and untouched; the others go on", async () => {
  const r = rig();
  r.task("proj#1", "PR_OPEN", { claimed: true, pr: 101 });
  r.task("proj#2", "MERGED", { claimed: true });
  r.state.reads.set("2", openRead());
  const lock = r.store.acquireTaskLock("proj#1");
  const rep = await reconcileTick(r.deps);
  assert.deepEqual(rep.skipped, [{ taskId: "proj#1", reason: "locked" }]);
  assert.ok(r.log.some((l) => l.startsWith("ticket.read 2")), "the other task was reconciled");
  r.store.releaseTaskLock(lock);
  r.cleanup();
});

test("one task that fails does not stop the others, and the failure is a finding", async () => {
  const r = rig();
  r.task("proj#1", "MERGED", { claimed: true });
  r.task("proj#2", "MERGED", { claimed: true });
  r.state.reads.set("2", openRead());
  const rep = await reconcileTick(r.deps);
  assert.ok(rep.findings.some((f) => f.taskId === "proj#1" && f.code === "unknown-evidence"));
  assert.ok(r.log.some((l) => l.startsWith("ticket.read 2")));
  assert.ok(r.store.listEvents("proj#2").some((e) => e.type === "ticket.seen"));
  r.cleanup();
});

test("a stale task is reported and writes nothing; a refused event is returned, not thrown", () => {
  const r = rig();
  const old = r.task("proj#1", "PR_OPEN", { claimed: true, pr: 101 });
  const facts = factsOf(r.store.listEvents("proj#1"));
  const sf = { limits: r.deps.limits, redact: (t: string) => t, facts };
  const refused = step(r.store, old, "pr-closed", { ...sf, hasOpenPr: false });
  assert.equal(refused.kind, "refused");
  moveTask(r.store, "proj#1", "needs-human");
  const before = r.snapshot();
  assert.deepEqual(step(r.store, old, "pr-closed", { ...sf, hasOpenPr: true }), { kind: "stale" });
  assert.equal(r.snapshot(), before);
  r.cleanup();
});

test("an open run of a task that left the states that run is stopped, every tick, until the run ends", async () => {
  const r = rig();
  r.task("proj#1", "PR_OPEN", { claimed: true });
  r.state.reads.set("1", openRead());
  assert.ok(reserveWithBudget({ store: r.store, limits: resolveLimits({}), project: "proj", taskId: "proj#1", role: "implement", now: new Date("2026-12-24T09:00:00Z"), activeSwitch: () => undefined }).allowed);
  await reconcileTick(r.deps);
  await reconcileTick(r.deps);
  assert.equal(r.log.filter((l) => l === "stop proj#1").length, 2);
  r.store.finishRun(r.store.listRuns("proj#1")[0]!.id, "done");
  await reconcileTick(r.deps);
  assert.equal(r.log.filter((l) => l === "stop proj#1").length, 2);
  assert.equal(sha(1).length, 40);
  r.cleanup();
});

test("two ticks at the same time: one does the work, the other skips the locked task; one merge event, one transition", async () => {
  const r = rig();
  r.task("proj#1", "AWAIT_HUMAN", { claimed: true, pr: 101 });
  r.store.beginPush("proj", "refs/heads/kiln/proj-1", sha(2));
  r.store.promotePush("proj", "refs/heads/kiln/proj-1");
  r.github.addPr({ headRef: "kiln/proj-1", state: "closed", mergedAt: "2026-12-01T00:00:00Z", mergeSha: sha(9), mergedBy: "alice", headSha: sha(2) });
  const [a, b] = await Promise.all([reconcileTick(r.deps), reconcileTick(r.deps)]);
  const skipped = [...a.skipped, ...b.skipped];
  assert.deepEqual(skipped.map((s) => s.reason), ["locked"]);
  assert.equal(r.store.listEvents("proj#1").filter((e) => e.type === "task.merged").length, 1);
  assert.equal(r.store.getTask("proj#1")?.status, "MERGED");
  assert.deepEqual(r.findings.filter((f) => f.code === "error"), []);
  r.cleanup();
});
