import assert from "node:assert/strict";
import { test } from "node:test";
import { ENGINE, openRead, rig, sha } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";

const BRANCH = "kiln/proj-1";
const REF = `refs/heads/${BRANCH}`;
const merged = { state: "closed" as const, mergedAt: "2026-12-01T00:00:00Z", mergeSha: sha(9), mergedBy: "alice", headSha: sha(2) };
const kinds = (r: ReturnType<typeof rig>, id: string) => r.store.listEvents(id).filter((e) => e.type === "human.intervention").map((e) => e.payload as { kind: string; by: string });

function withPr(r: ReturnType<typeof rig>): void {
  r.store.beginPush("proj", REF, sha(2));
  r.store.promotePush("proj", REF);
}

test("a person's merge: one intervention with the login of the person; the engine's own merge writes none", async () => {
  for (const [mergedBy, want] of [["alice", [{ kind: "merged_by_person", by: "alice" }]], [ENGINE, []]] as const) {
    const r = rig();
    r.task("proj#1", "PR_OPEN", { claimed: true, pr: 101 });
    withPr(r);
    r.github.addPr({ headRef: BRANCH, ...merged, mergedBy });
    await reconcileTick(r.deps);
    assert.deepEqual(kinds(r, "proj#1").map((p) => ({ kind: p.kind, by: p.by })), want, mergedBy);
    r.cleanup();
  }
});

test("a person merges the PR of a task that was replaced (CANCELLED): the merge record and the intervention are written together, and the task stays CANCELLED", async () => {
  const r = rig();
  r.task("proj#1", "PR_OPEN", { claimed: true, pr: 101 });
  withPr(r);
  const s = r.store;
  r.state.reads.set("1", openRead());
  // proj#1 is cancelled the way the engine does it: the state table's ticket-edited event
  const { step } = await import("../scheduler/testkit.ts");
  step(s, "proj#1", "ticket-edited", { everClaimed: true });
  assert.equal(s.getTask("proj#1")?.status, "CANCELLED");
  await reconcileTick(r.deps); // the version duty makes proj#1@v2
  assert.ok(s.getTask("proj#1@v2"));
  const before = kinds(r, "proj#1").length;
  r.github.addPr({ headRef: BRANCH, ...merged });
  await reconcileTick(r.deps);
  const types = s.listEvents("proj#1").map((e) => e.type);
  assert.ok(types.includes("task.merged"));
  assert.equal(s.getTask("proj#1")?.status, "CANCELLED");
  assert.deepEqual(kinds(r, "proj#1").slice(before).map((p) => ({ kind: p.kind, by: p.by })), [{ kind: "merged_by_person", by: "alice" }]);
  r.cleanup();
});
