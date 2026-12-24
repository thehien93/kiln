import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_PENDING_REVERTS, addPendingRevert, clearPendingCap, listPendingReverts, markPendingReported, pendingCapReached } from "../store/index.ts";
import { revertTargets } from "./revert-duty.ts";
import { PROJECT, merged, rig, sha } from "./testkit.ts";
import type { Rig } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";

const status = (r: Rig, id: string) => r.store.getTask(id)?.status;
const revertEvents = (r: Rig, id: string) => r.store.listEvents(id).filter((e) => e.type === "task.reverted").map((e) => e.payload);
const revert = (s: string) => ({ sha: sha(500), message: `Revert "x"\n\nThis reverts commit ${s}.` });

test("revertTargets reads both forms of spec 8.1 and only this repo's PR; a short SHA or another repo is nothing", () => {
  const full = sha(9);
  assert.deepEqual(revertTargets(`Revert\n\nThis reverts commit ${full}.`, "acme/app"), { shas: [full], prs: [] });
  assert.deepEqual(revertTargets("Revert \"x\"\n\nReverts acme/app#101\n", "acme/app"), { shas: [], prs: [101] });
  assert.deepEqual(revertTargets("Reverts other/app#101", "acme/app"), { shas: [], prs: [] });
  assert.deepEqual(revertTargets("This reverts commit abc1234", "acme/app"), { shas: [], prs: [] });
  assert.deepEqual(revertTargets("see Reverts acme/app#101 in text", "acme/app"), { shas: [], prs: [] }, "only a line of its own");
});

test("a revert of the merge SHA: task.reverted once, REVERTED for MERGED, LEARNING and DONE, one signal, the run stopped", async () => {
  for (const state of ["MERGED", "LEARNING", "DONE"] as const) {
    const r = rig();
    merged(r, "proj#1", state, sha(9));
    r.state.commits = [revert(sha(9))];
    await reconcileTick(r.deps);
    assert.equal(status(r, "proj#1"), "REVERTED", state);
    assert.deepEqual(revertEvents(r, "proj#1"), [{ sha: sha(9) }]);
    assert.deepEqual(r.signals.map((s) => s.kind), ["revert"]);
    const before = r.snapshot();
    await reconcileTick(r.deps);
    assert.equal(r.snapshot(), before, `${state}: a second tick changes nothing`);
    assert.equal(r.signals.length, 1);
    r.cleanup();
  }
});

test("GitHub's `Reverts owner/repo#N` finds the merge SHA through pr.opened, with no SHA in the message", async () => {
  const r = rig();
  merged(r, "proj#1", "MERGED", sha(9), [], 101);
  r.state.commits = [{ sha: sha(500), message: "Revert \"Fix\"\n\nReverts acme/app#101" }];
  await reconcileTick(r.deps);
  assert.equal(status(r, "proj#1"), "REVERTED");
  r.cleanup();
});

test("a revert of a SHA in built_on reverts the later version; the superseded v1 that merged stays CANCELLED with only the event", async () => {
  const r = rig();
  r.store.createVersion({ id: "proj#1@v2", project: PROJECT, maxRuns: 10, version: 2, ticketHash: "h", events: [] });
  merged(r, "proj#1", "BLOCKED", sha(9));
  const { step } = await import("../scheduler/testkit.ts");
  step(r.store, "proj#1", "abandon");
  // v2 merged on top of v1 (built_on = [v1's merge]).
  r.store.appendEvent({ taskId: "proj#1@v2", type: "task.claimed", payload: {} });
  r.state.commits = [revert(sha(9))];
  const v2 = r.store.getTask("proj#1@v2");
  assert.ok(v2);
  for (const [name, ctx] of [["readiness-ok"], ["claim", { depsSatisfied: true }], ["setup-ok", { skipsPlan: true }], ["done"], ["verify-pass"], ["accept"], ["needs-human"], ["review-allows"], ["merge-done"]] as const) step(r.store, "proj#1@v2", name, ctx);
  r.store.appendEvent({ taskId: "proj#1@v2", type: "task.merged", payload: { mergeSha: sha(10), prHeadSha: sha(3), builtOn: [sha(9)], by: "engine" } });
  await reconcileTick(r.deps);
  assert.equal(status(r, "proj#1"), "CANCELLED");
  assert.equal(status(r, "proj#1@v2"), "REVERTED");
  assert.deepEqual(revertEvents(r, "proj#1"), [{ sha: sha(9) }]);
  assert.deepEqual(revertEvents(r, "proj#1@v2"), []);
  r.cleanup();
});

test("crash after task.reverted was written and before the transition: the next tick finishes with one event", async () => {
  const r = rig();
  merged(r, "proj#1", "MERGED", sha(9));
  r.store.appendEvent({ taskId: "proj#1", type: "task.reverted", payload: { sha: sha(9) } });
  r.state.commits = [revert(sha(9))];
  await reconcileTick(r.deps);
  assert.equal(status(r, "proj#1"), "REVERTED");
  assert.equal(revertEvents(r, "proj#1").length, 1);
  r.cleanup();
});

test("the cursor moves only after a complete read; a truncated read still records what it found; a failing read changes nothing", async () => {
  const r = rig();
  merged(r, "proj#1", "MERGED", sha(9));
  r.state.commits = [revert(sha(9))];
  r.state.complete = false;
  const rep = await reconcileTick(r.deps);
  assert.equal(r.state.advanced, 0);
  assert.ok(rep.findings.some((f) => f.phase === "revert" && f.code === "truncated"));
  assert.equal(status(r, "proj#1"), "REVERTED");
  const q = rig();
  merged(q, "proj#1", "MERGED", sha(9));
  q.state.baseFails = new Error("502");
  q.state.commits = [revert(sha(9))];
  const before = q.snapshot();
  await reconcileTick(q.deps);
  assert.equal(q.snapshot(), before);
  assert.equal(q.state.advanced, 0);
  r.cleanup();
  q.cleanup();
});

test("a revert commit that names no recorded SHA, or a SHA nobody merged, changes nothing", async () => {
  const r = rig();
  merged(r, "proj#1", "MERGED", sha(9));
  r.state.commits = [revert(sha(77)), { sha: sha(78), message: "Revert something else" }];
  const before = r.snapshot();
  await reconcileTick(r.deps);
  assert.equal(r.snapshot(), before);
  assert.equal(r.state.advanced, 1);
  r.cleanup();
});

const REF = "refs/heads/kiln/proj-1";
function handMerged(r: Rig): void {
  r.task("proj#1", "AWAIT_HUMAN", { claimed: true, pr: 101 });
  r.store.beginPush(PROJECT, REF, sha(2));
  r.store.promotePush(PROJECT, REF);
  r.github.addPr({ headRef: "kiln/proj-1", state: "closed", mergedAt: "2026-12-01T00:00:00Z", mergeSha: sha(9), mergedBy: "alice", headSha: sha(2) });
}

test("a merge by hand and its revert in ONE window: the revert is kept pending and applied, in the same tick and after the cursor moved", async () => {
  const r = rig();
  handMerged(r);
  r.state.commits = [revert(sha(9))];
  await reconcileTick(r.deps);
  assert.deepEqual(revertEvents(r, "proj#1"), [{ sha: sha(9) }], "the merge was recorded in the middle of the tick, the revert found it at its end");
  assert.ok(r.state.advanced >= 1, "the cursor moved");
  r.state.commits = []; // the source never shows that window again
  await reconcileTick(r.deps);
  assert.equal(status(r, "proj#1"), "REVERTED");
  assert.deepEqual(r.signals.map((s) => s.kind), ["revert"]);
  const before = r.snapshot();
  await reconcileTick(r.deps);
  assert.equal(r.snapshot(), before);
  r.cleanup();
});

test("a crash after the pending row and before anything else: the next tick applies it without the commit", async () => {
  const r = rig();
  merged(r, "proj#1", "MERGED", sha(9));
  addPendingRevert(r.store, PROJECT, `sha:${sha(9)}`);
  r.state.commits = [];
  await reconcileTick(r.deps);
  assert.equal(status(r, "proj#1"), "REVERTED");
  assert.deepEqual(listPendingReverts(r.store, PROJECT), [], "the row is dropped once it matched");
  r.cleanup();
});

test("a revert of a merge that is never recorded stays pending and is reported ONCE after the wait", async () => {
  const r = rig({ pendingRevertReportMs: 1000 });
  r.state.commits = [revert(sha(77))];
  await reconcileTick(r.deps);
  assert.equal(r.signals.length, 0, "not yet");
  r.clock.advance(2000);
  await reconcileTick(r.deps);
  await reconcileTick(r.deps);
  assert.deepEqual(r.signals, [{ kind: "revert-unmatched", target: `sha:${sha(77)}` }]);
  assert.equal(listPendingReverts(r.store, PROJECT).length, 1, "kept: the merge may still be recorded");
  r.cleanup();
});

test("two reverts of ONE sha (in one window, then again in a later one): one task.reverted, one signal, one transition", async () => {
  const r = rig();
  merged(r, "proj#1", "MERGED", sha(9));
  r.state.commits = [revert(sha(9)), { sha: sha(501), message: `Revert "Revert"\n\nThis reverts commit ${sha(9)}.` }];
  await reconcileTick(r.deps);
  r.state.commits = [revert(sha(9))];
  await reconcileTick(r.deps);
  await reconcileTick(r.deps);
  assert.deepEqual(revertEvents(r, "proj#1"), [{ sha: sha(9) }]);
  assert.deepEqual(r.signals.map((s) => s.kind), ["revert"]);
  assert.equal(r.store.listEvents("proj#1").filter((e) => e.type === "task.transition" && (e.payload as { event: string }).event === "revert-detected").length, 1);
  assert.deepEqual(listPendingReverts(r.store, PROJECT), []);
  r.cleanup();
});

test("the pending list is bounded: at the limit the cursor stays, a finding and a signal say so, and nothing is lost", async () => {
  const r = rig();
  for (let i = 0; i < MAX_PENDING_REVERTS; i++) addPendingRevert(r.store, PROJECT, `pr:${i + 1000}`);
  r.state.commits = [revert(sha(77))];
  const rep = await reconcileTick(r.deps);
  assert.equal(r.state.advanced, 0, "the cursor did not move");
  assert.ok(rep.findings.some((f) => f.code === "pending-full"));
  assert.deepEqual(r.signals, [{ kind: "revert-unmatched", target: "limit" }]);
  assert.equal(listPendingReverts(r.store, PROJECT).length, MAX_PENDING_REVERTS, "the new one was not stored");
  r.cleanup();
});

test("reported pending rows are deleted after the stated time; an unreported row stays", async () => {
  const r = rig({ pendingRevertReportMs: 1000, pendingRevertKeepMs: 5000 });
  r.state.commits = [revert(sha(77))];
  await reconcileTick(r.deps);
  addPendingRevert(r.store, PROJECT, `sha:${sha(78)}`);
  r.clock.advance(2000);
  r.state.commits = [];
  await reconcileTick(r.deps); // both are old enough to be reported
  r.clock.advance(1000);
  assert.equal(listPendingReverts(r.store, PROJECT).filter((p) => p.reportedAt !== null).length, 2);
  r.clock.advance(5000);
  await reconcileTick(r.deps);
  assert.deepEqual(listPendingReverts(r.store, PROJECT), [], "deleted once reported and kept long enough");
  r.cleanup();
});

const fake = (n: number, from = 10_000): string => Array.from({ length: n }, (_, i) => `This reverts commit ${(from + i).toString(16).padStart(40, "0")}.`).join("\n");

async function attack(r: Rig, commits: { sha: string; message: string }[]): Promise<void> {
  merged(r, "proj#1", "MERGED", sha(9));
  r.state.history = new Set([sha(9)]);
  r.state.commits = [...commits, revert(sha(9))];
  await reconcileTick(r.deps);
}

test("the attack, 2000 invented lines in ONE commit: nothing is stored, one finding, the real revert after it is still seen", async () => {
  const r = rig();
  await attack(r, [{ sha: sha(600), message: `Squash\n\n${fake(2000)}` }]);
  assert.deepEqual(listPendingReverts(r.store, PROJECT), []);
  assert.equal(r.findings.filter((f) => f.code === "revert-target-not-in-history").length, 1);
  assert.deepEqual(revertEvents(r, "proj#1"), [{ sha: sha(9) }], "the real revert was written in the same tick");
  await reconcileTick(r.deps);
  assert.equal(status(r, "proj#1"), "REVERTED");
  assert.ok(r.state.advanced >= 1, "the cursor moved");
  r.cleanup();
});

test("the attack spread over 2500 commits: nothing is stored, one finding per commit, the real revert is still seen", async () => {
  const r = rig();
  await attack(r, Array.from({ length: 2500 }, (_, i) => ({ sha: sha(700 + i), message: `Squash\n\n${fake(1, 20_000 + i)}` })));
  assert.deepEqual(listPendingReverts(r.store, PROJECT), []);
  assert.equal(r.findings.filter((f) => f.code === "revert-target-not-in-history").length, 2500);
  await reconcileTick(r.deps);
  assert.equal(status(r, "proj#1"), "REVERTED");
  r.cleanup();
});

test("when the history cannot be asked nothing is dropped and the cursor stays; the next tick asks again", async () => {
  const r = rig();
  merged(r, "proj#1", "MERGED", sha(9));
  r.state.history = new Set([sha(9), sha(55)]);
  r.state.commits = [{ sha: sha(600), message: fake(1, 55) }];
  r.state.historyFails = true;
  await reconcileTick(r.deps);
  assert.equal(r.state.advanced, 0, "the cursor stays");
  assert.deepEqual(listPendingReverts(r.store, PROJECT), []);
  r.state.historyFails = false;
  await reconcileTick(r.deps);
  assert.ok(r.state.advanced >= 1);
  assert.deepEqual(listPendingReverts(r.store, PROJECT).map((p) => p.target), [`sha:${sha(55)}`], "the real target is kept pending once the history answers");
  r.cleanup();
});

test("the cap: oldest reported rows go first, a person is told ONCE, and while nobody looked a dependent counts as not satisfied", async () => {
  const r = rig();
  merged(r, "proj#5", "MERGED", sha(5));
  r.task("proj#6", "RUNNING", { claimed: true });
  r.state.deps.set("proj#6", ["proj#5"]);
  for (let i = 0; i < MAX_PENDING_REVERTS; i++) addPendingRevert(r.store, PROJECT, `pr:${i + 1000}`);
  r.state.commits = [revert(sha(77))];
  r.state.history = new Set([sha(77), sha(5)]);
  await reconcileTick(r.deps);
  await reconcileTick(r.deps);
  assert.equal(r.signals.filter((s) => s.kind === "revert-unmatched").length, 1, "once, not at every tick");
  assert.ok(pendingCapReached(r.store, PROJECT));
  assert.equal(status(r, "proj#6"), "BLOCKED", "the dependent is not left running on a merge nobody can vouch for");
  // a person looked: the list has room (a reported row), the flag is cleared
  clearPendingCap(r.store, PROJECT);
  assert.ok(!pendingCapReached(r.store, PROJECT));
  r.cleanup();
});

test("at the cap a REPORTED row makes room for a new one", () => {
  const r = rig();
  for (let i = 0; i < MAX_PENDING_REVERTS; i++) addPendingRevert(r.store, PROJECT, `pr:${i + 1000}`);
  assert.equal(addPendingRevert(r.store, PROJECT, "pr:1"), "full");
  markPendingReported(r.store, PROJECT, "pr:1005");
  assert.equal(addPendingRevert(r.store, PROJECT, "pr:1"), "stored");
  assert.equal(listPendingReverts(r.store, PROJECT).length, MAX_PENDING_REVERTS);
  assert.ok(!listPendingReverts(r.store, PROJECT).some((p) => p.target === "pr:1005"));
  r.cleanup();
});
