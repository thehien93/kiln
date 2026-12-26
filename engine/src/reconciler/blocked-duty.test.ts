import assert from "node:assert/strict";
import { test } from "node:test";
import { abandonTask } from "../resume/act.ts";
import { step } from "../scheduler/testkit.ts";
import { rig, openRead, sha } from "./testkit.ts";
import type { Rig } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";

const BRANCH = "kiln/proj-1";
const comments = (r: Rig): string[] => r.log.filter((l) => l.startsWith("ticket.comment"));

function blocked(state: "RUNNING" | "PR_OPEN" = "RUNNING"): Rig {
  const r = rig();
  r.task("proj#1", state, { claimed: true, pr: state === "PR_OPEN" ? 101 : undefined });
  r.state.reads.set("1", openRead());
  if (state === "PR_OPEN") { r.store.beginPush("proj", `refs/heads/${BRANCH}`, sha(2)); r.store.promotePush("proj", `refs/heads/${BRANCH}`); r.github.addPr({ headRef: BRANCH, headSha: sha(2) }); }
  step(r.store, "proj#1", state === "RUNNING" ? "policy-violation" : "deps-unsatisfied");
  return r;
}

test("criterion 6: a blocked task gets ONE comment on its ticket that names the reason, the class and the exact commands for this task", async () => {
  const r = blocked();
  await reconcileTick(r.deps);
  await reconcileTick(r.deps);
  await reconcileTick(r.deps);
  assert.equal(comments(r).length, 1, "once, however many ticks");
  const text = [...r.state.posted].length;
  assert.equal(text, 1);
});

test("criterion 6: the text carries the reason, the class and both commands, quoted for a shell", async () => {
  const r = blocked();
  let body = "";
  r.deps.tickets.commentOnce = async (_ref, _marker, text) => { body = text; return { posted: true }; };
  await reconcileTick(r.deps);
  assert.match(body, /Blocked: policy \(class policy\)/);
  assert.ok(body.includes("kiln resume 'proj#1'"), body);
  assert.ok(body.includes("kiln abandon 'proj#1'"), body);
  assert.match(body, /comment of yours on this ticket, written after this one/);
});

test("criterion 6: a task blocked again later is commented again (one comment per block)", async () => {
  const r = blocked();
  await reconcileTick(r.deps);
  step(r.store, "proj#1", "resume", {});
  r.store.appendEvent({ taskId: "proj#1", type: "task.claimed", payload: { worker: "w", leaseUntil: "x" } });
  for (const [n, c] of [["claim", { depsSatisfied: true }], ["setup-ok", { skipsPlan: true }], ["policy-violation", {}]] as const) step(r.store, "proj#1", n, c);
  await reconcileTick(r.deps);
  assert.equal(comments(r).length, 2);
});

test("criterion 6: a failing comment is a finding, the task stays as it is, and the next tick tries again", async () => {
  const r = blocked();
  r.state.commentFails = new Error("503");
  await reconcileTick(r.deps);
  assert.equal(comments(r).length, 0);
  assert.ok(r.findings.some((f) => f.phase === "ticket" && f.code === "unknown-evidence"));
  r.state.commentFails = undefined;
  await reconcileTick(r.deps);
  assert.equal(comments(r).length, 1);
});

test("criterion 5: the PR of an abandoned task is closed with the reason of the person, and the branch is not deleted", async () => {
  const r = blocked("PR_OPEN");
  const lock = r.store.acquireTaskLock("proj#1");
  const out = abandonTask({ store: r.store, taskId: "proj#1", lock, limits: { maxAttempts: 3, maxInfra: 3, maxMergeLaps: 3 }, redact: (t) => t });
  r.store.releaseTaskLock(lock);
  assert.equal(out.kind, "abandoned");
  await reconcileTick(r.deps);
  assert.equal(r.github.prs[0]?.state, "closed");
  assert.match(r.github.comments.at(-1)?.body ?? "", /a person abandoned the task \(kiln abandon\)\. The branch stays\./);
  assert.equal(r.github.log.some((l) => /DELETE .*git\/refs/.test(l)), false, "the branch is never deleted");
  assert.equal(r.store.getTask("proj#1")!.status, "CANCELLED");
});
