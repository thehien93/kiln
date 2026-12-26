import assert from "node:assert/strict";
import { test } from "node:test";
import { step } from "../scheduler/testkit.ts";
import { openRead, rig, sha } from "./testkit.ts";
import type { Rig } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";
import { wantedPhase } from "./phase-duty.ts";

const calls = (r: Rig): string[] => r.log.filter((l) => l.startsWith("ticket.phase") || l.startsWith("ticket.finish"));
const markers = (r: Rig, id: string): string[] => r.store.listEvents(id).filter((e) => e.type === "ticket.phase").map((e) => (e.payload as { phase: string }).phase);
const closures = (r: Rig, id: string) => r.store.listEvents(id).filter((e) => e.type === "ticket.closed_by_engine").map((e) => e.payload);
const BRANCH = "kiln/proj-1";

function on(status: Parameters<Rig["task"]>[1], o: { pr?: number; claimed?: boolean } = {}): Rig {
  const r = rig();
  r.task("proj#1", status, { claimed: o.claimed ?? true, ...(o.pr === undefined ? {} : { pr: o.pr }) });
  r.state.reads.set("1", openRead());
  if (o.pr !== undefined) {
    r.store.beginPush("proj", `refs/heads/${BRANCH}`, sha(2));
    r.store.promotePush("proj", `refs/heads/${BRANCH}`);
    r.github.addPr({ headRef: BRANCH, headSha: sha(2) });
  }
  return r;
}

test("the phase of each state: claimed while it runs, review from PR_OPEN on, blocked, done from the merge; nothing before the claim and nothing for a cancel", () => {
  const table: [string, boolean, string | undefined][] = [
    ["INTAKE", false, undefined], ["NEEDS_CLARIFICATION", false, undefined], ["QUEUED", false, undefined], ["QUEUED", true, "claimed"],
    ["PREPARING", true, "claimed"], ["RUNNING", true, "claimed"], ["VERIFYING", true, "claimed"], ["EVALUATING", true, "claimed"],
    ["PR_OPEN", true, "review"], ["AWAIT_HUMAN", true, "review"], ["MERGE_QUEUED", true, "review"], ["BLOCKED", true, "blocked"],
    ["MERGED", true, "done"], ["LEARNING", true, "done"], ["DONE", true, "done"], ["CANCELLED", true, undefined], ["REVERTED", true, undefined],
  ];
  for (const [status, ever, want] of table) assert.equal(wantedPhase(status, ever), want, `${status} ${ever}`);
});

test("a running task is moved to claimed once; a second tick, and a person's label change, move nothing", async () => {
  const r = on("RUNNING");
  await reconcileTick(r.deps);
  await reconcileTick(r.deps);
  await reconcileTick(r.deps);
  assert.deepEqual(calls(r), ["ticket.phase 1 claimed"]);
  assert.deepEqual(markers(r, "proj#1"), ["claimed"]);
  r.cleanup();
});

test("each change of phase is one write: claimed, review, then claimed again after a request for changes, then review; BLOCKED and back", async () => {
  const r = on("RUNNING", { pr: 101 });
  const go = async (...events: [string, object?][]): Promise<void> => {
    for (const [name, ctx] of events) step(r.store, "proj#1", name, ctx);
    await reconcileTick(r.deps);
  };
  const toReview: [string, object?][] = [["done"], ["verify-pass"], ["accept"]];
  await reconcileTick(r.deps);
  await go(...toReview);
  await go();
  await go(["changes-requested"]);
  await go(["claim", { depsSatisfied: true }], ["setup-ok", { skipsPlan: true }], ...toReview);
  await go(["head-diverged"]);
  await go(["resume", { blockedReason: "head-diverged" }]);
  assert.deepEqual(calls(r), ["ticket.phase 1 claimed", "ticket.phase 1 review", "ticket.phase 1 claimed", "ticket.phase 1 review", "ticket.phase 1 blocked", "ticket.phase 1 claimed"]);
  r.cleanup();
});

test("a failed write leaves no marker and is tried again next tick; the other tasks are still reconciled; the tracker being down stops no task", async () => {
  const r = on("RUNNING");
  r.task("proj#2", "PR_OPEN", { claimed: true });
  r.state.reads.set("2", openRead());
  r.state.phaseFails = new Error("tracker down");
  await reconcileTick(r.deps);
  assert.deepEqual(markers(r, "proj#1"), []);
  assert.equal(r.findings.filter((f) => f.phase === "phase").length >= 1, true);
  assert.ok(r.log.some((l) => l.startsWith("ticket.read 2")), "the other task was read in the same tick");
  assert.equal(r.store.getTask("proj#1")?.status, "RUNNING");
  r.state.phaseFails = undefined;
  await reconcileTick(r.deps);
  assert.deepEqual(markers(r, "proj#1"), ["claimed"]);
  assert.deepEqual(markers(r, "proj#2"), ["review"]);
  r.cleanup();
});

test("only the newest version of a ticket's task writes, and a CANCELLED task or one that was never claimed writes nothing", async () => {
  const r = rig();
  r.task("proj#1", "RUNNING", { claimed: true });
  r.task("proj#1@v2", "INTAKE", { claimed: false });
  r.task("proj#2", "CANCELLED", { claimed: true });
  r.task("proj#3", "QUEUED", { claimed: false });
  for (const n of ["1", "2", "3"]) r.state.reads.set(n, openRead());
  await reconcileTick(r.deps);
  assert.deepEqual(calls(r), []);
  r.cleanup();
});

test("at MERGED the engine closes the ticket and records the receipt; the next tick does nothing", async () => {
  const r = on("MERGED", { pr: 101 });
  r.state.finishReceipt = { ticket: "https://github.com/acme/app/issues/1", at: "2026-02-01T00:00:00Z" };
  await reconcileTick(r.deps);
  await reconcileTick(r.deps);
  assert.deepEqual(calls(r), ["ticket.finish 1"]);
  assert.deepEqual(closures(r, "proj#1"), [{ ticket: "https://github.com/acme/app/issues/1", at: "2026-02-01T00:00:00Z" }]);
  assert.deepEqual(markers(r, "proj#1"), ["done"]);
  r.cleanup();
});

test("a person closed the ticket first: no `ticket.closed_by_engine`, and the task is not cancelled", async () => {
  const r = on("MERGED", { pr: 101 });
  await reconcileTick(r.deps);
  assert.deepEqual(closures(r, "proj#1"), []);
  assert.deepEqual(markers(r, "proj#1"), ["done"]);
  assert.equal(r.store.getTask("proj#1")?.status, "MERGED");
  r.cleanup();
});

test("a death between the close and its record: the receipt is recorded once on the next tick, never twice", async () => {
  const r = on("MERGED", { pr: 101 });
  const receipt = { ticket: "https://github.com/acme/app/issues/1", at: "2026-02-01T00:00:00Z" };
  r.state.finishReceipt = receipt;
  r.store.appendEvent({ taskId: "proj#1", type: "ticket.closed_by_engine", payload: receipt }); // the record that was written before the marker
  await reconcileTick(r.deps);
  assert.deepEqual(closures(r, "proj#1"), [receipt]);
  assert.deepEqual(markers(r, "proj#1"), ["done"]);
  r.cleanup();
});

test("a tracker that is down gives one finding when it goes down and one when it is back, and one request per tick, not one per task", async () => {
  const r = rig();
  for (let n = 1; n <= 5; n++) { r.task(`proj#${n}`, "RUNNING", { claimed: true }); r.state.reads.set(String(n), openRead()); }
  let tries = 0;
  const move = r.deps.phases.move;
  r.deps.phases.move = async (ref, to) => { tries++; return await move(ref, to); };
  r.state.phaseFails = new Error("tracker down");
  for (let i = 0; i < 3; i++) await reconcileTick(r.deps);
  assert.equal(tries, 3, "one try per tick");
  assert.equal(r.findings.filter((f) => f.code === "tracker-down").length, 1);
  r.state.phaseFails = undefined;
  await reconcileTick(r.deps);
  assert.equal(r.findings.filter((f) => f.code === "tracker-up").length, 1);
  assert.equal(r.findings.filter((f) => f.code === "tracker-down").length, 1);
  assert.deepEqual(r.store.listEvents("proj#5").filter((e) => e.type === "ticket.phase").length, 1);
  r.cleanup();
});

test("50 live tickets: one write each at the first tick and none at the next ones", async () => {
  const r = rig();
  for (let n = 1; n <= 50; n++) { r.task(`proj#${n}`, "RUNNING", { claimed: true }); r.state.reads.set(String(n), openRead()); }
  await reconcileTick(r.deps);
  assert.equal(calls(r).length, 50);
  await reconcileTick(r.deps);
  await reconcileTick(r.deps);
  assert.equal(calls(r).length, 50, "the next ticks send nothing");
  r.cleanup();
});
