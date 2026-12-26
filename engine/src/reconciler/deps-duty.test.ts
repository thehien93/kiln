import assert from "node:assert/strict";
import { test } from "node:test";
import { step } from "../scheduler/testkit.ts";
import { PROJECT, merged, rig, sha } from "./testkit.ts";
import type { Rig } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";

const status = (r: Rig, id: string) => r.store.getTask(id)?.status;
// The comment of the block itself (blocked-duty.test.ts) is not what these tests count: only the comments about the dependency.
const comments = (r: Rig) => r.log.filter((l) => l.startsWith("ticket.comment") && !l.includes("Blocked:"));
const revertPrereq = (r: Rig) => { r.state.commits = [{ sha: sha(500), message: `This reverts commit ${sha(9)}.` }]; };

function dependent(r: Rig, id: string, state: Parameters<Rig["task"]>[1]): void {
  r.task(id, state, { claimed: state !== "INTAKE" && state !== "QUEUED" });
  r.state.deps.set(id, ["proj#5"]);
}

test("§3 and 4.2 for every state: waiting tasks stay and are told, running ones become BLOCKED (spec), merged ones are only told", async () => {
  const cases: [Parameters<Rig["task"]>[1], string][] = [
    ["INTAKE", "INTAKE"], ["QUEUED", "QUEUED"], ["BLOCKED", "BLOCKED"],
    ["PREPARING", "BLOCKED"], ["RUNNING", "BLOCKED"], ["VERIFYING", "BLOCKED"], ["EVALUATING", "BLOCKED"],
    ["PR_OPEN", "BLOCKED"], ["AWAIT_HUMAN", "BLOCKED"], ["MERGE_QUEUED", "BLOCKED"],
    ["MERGED", "MERGED"], ["LEARNING", "LEARNING"], ["DONE", "DONE"],
  ];
  for (const [from, to] of cases) {
    const r = rig();
    merged(r, "proj#5", "MERGED", sha(9));
    dependent(r, "proj#6", from);
    revertPrereq(r);
    await reconcileTick(r.deps);
    assert.equal(status(r, "proj#6"), to, from);
    assert.deepEqual(r.signals.filter((s) => s.kind === "deps-unsatisfiable").map((s) => (s as { taskId: string }).taskId), ["proj#6"], from);
    assert.equal(comments(r).length, 1, `${from}: one comment`);
    if (to === "BLOCKED" && from !== "BLOCKED") {
      const p = r.store.listEvents("proj#6").filter((e) => e.type === "task.transition").at(-1)?.payload as Record<string, unknown>;
      assert.deepEqual({ ev: p["event"], reason: p["reason"], fc: p["failure_class"] }, { ev: "deps-unsatisfied", reason: "spec", fc: "spec" }, from);
      assert.ok(r.log.includes("stop proj#6"), `${from}: the run is stopped`);
    }
    const before = r.snapshot();
    await reconcileTick(r.deps);
    assert.equal(r.snapshot(), before, `${from}: a second tick changes nothing`);
    assert.equal(comments(r).length, 1);
    r.cleanup();
  }
});

test("crash after the dependent was blocked and before it was told: the next tick tells it, once", async () => {
  const r = rig();
  merged(r, "proj#5", "MERGED", sha(9));
  dependent(r, "proj#6", "RUNNING");
  revertPrereq(r);
  r.state.commentFails = new Error("tracker down");
  await reconcileTick(r.deps);
  assert.equal(status(r, "proj#6"), "BLOCKED");
  assert.equal(comments(r).length, 0);
  r.state.commentFails = undefined;
  await reconcileTick(r.deps);
  assert.equal(comments(r).length, 1);
  await reconcileTick(r.deps);
  assert.equal(comments(r).length, 1);
  r.cleanup();
});

test("a prerequisite that ended without a merge (every version CANCELLED) tells its dependents; v1 CANCELLED with v2 alive does not", async () => {
  const dead = rig();
  dead.task("proj#5", "BLOCKED", { claimed: true });
  step(dead.store, "proj#5", "abandon");
  dependent(dead, "proj#6", "QUEUED");
  await reconcileTick(dead.deps);
  assert.equal(comments(dead).length, 1);
  assert.equal(status(dead, "proj#6"), "QUEUED");

  const alive = rig();
  alive.task("proj#5", "BLOCKED", { claimed: true });
  step(alive.store, "proj#5", "abandon");
  alive.store.createVersion({ id: "proj#5@v2", project: PROJECT, maxRuns: 10, version: 2, ticketHash: "h", events: [] });
  dependent(alive, "proj#6", "QUEUED");
  await reconcileTick(alive.deps);
  assert.equal(comments(alive).length, 0);
  dead.cleanup();
  alive.cleanup();
});

test("a prerequisite that is still waiting, or merged and not reverted, tells nobody", async () => {
  const r = rig();
  r.task("proj#5", "QUEUED", { claimed: false });
  dependent(r, "proj#6", "QUEUED");
  await reconcileTick(r.deps);
  assert.equal(comments(r).length, 0);
  merged(r, "proj#7", "MERGED", sha(11));
  r.state.deps.set("proj#6", ["proj#7"]);
  await reconcileTick(r.deps);
  assert.equal(comments(r).length, 0);
  r.cleanup();
});

test("a new revert of the same prerequisite is a new notice; the same one is not", async () => {
  const r = rig();
  merged(r, "proj#5", "MERGED", sha(9));
  r.store.appendEvent({ taskId: "proj#5", type: "task.merged", payload: { mergeSha: sha(10), prHeadSha: sha(3), builtOn: [], by: "human" } });
  dependent(r, "proj#6", "QUEUED");
  r.state.commits = [{ sha: sha(500), message: `This reverts commit ${sha(9)}.` }];
  await reconcileTick(r.deps);
  assert.equal(comments(r).length, 0, "sha(10) still satisfies it");
  r.state.commits = [...r.state.commits, { sha: sha(501), message: `This reverts commit ${sha(10)}.` }];
  await reconcileTick(r.deps);
  assert.equal(comments(r).length, 1);
  r.cleanup();
});

test("a failing depends_on source is unknown: nothing changes", async () => {
  const r = rig();
  merged(r, "proj#5", "MERGED", sha(9));
  dependent(r, "proj#6", "RUNNING");
  revertPrereq(r);
  r.state.depsFail = new Error("task.yaml unreadable");
  await reconcileTick(r.deps);
  assert.equal(status(r, "proj#6"), "RUNNING");
  assert.ok(r.findings.some((f) => f.phase === "deps" && f.code === "unknown-evidence"));
  r.cleanup();
});
