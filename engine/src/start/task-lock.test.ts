import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileTick } from "../reconciler/index.ts";
import { rig } from "../reconciler/testkit.ts";

// The loop's push (publish/push.ts `pushBranch`) and its crash recovery (checkpoint/recover.ts) hold a task's lock with
// `store.withTaskLock(taskId, ...)`. The tick takes the same key, so it never changes a task in the middle of a push.
test("while the loop's own lock function holds the task, the tick skips that task and works on the others; when it is released the tick takes it", async () => {
  const r = rig();
  r.task("proj#1", "PR_OPEN", { claimed: true, pr: 101 });
  r.task("proj#2", "MERGED", { claimed: true });
  r.state.reads.set("2", { ticket: { ref: "2", url: "https://github.com/acme/app/issues/2", title: "t", body: "b", labels: [], open: true, stateReason: null, closedAt: null, updatedAt: "2026-01-01T00:00:00Z" }, closure: { open: true }, editTrusted: true, closeTrusted: true });
  const during = await r.store.withTaskLock("proj#1", async () => await reconcileTick(r.deps));
  assert.deepEqual(during.skipped, [{ taskId: "proj#1", reason: "locked" }]);
  const after = await reconcileTick(r.deps);
  assert.deepEqual(after.skipped, []);
  r.cleanup();
});
