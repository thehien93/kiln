import assert from "node:assert/strict";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { step } from "../scheduler/testkit.ts";
import { Store, listEngineEvents } from "../store/index.ts";
import { personActs, readNet, seedNet, ticket } from "./fake-net.ts";
import type { PersonAct } from "./fake-net.ts";
import { T, lines, reader, rig, start, status, stopAndExpect, wait } from "./process-kit.ts";
import type { Child, Rig, Scenario } from "./process-kit.ts";

// The phase of the ticket (#200), through the real `kiln start` process with GitHub at the HTTP edge (fake-net.ts): what the engine writes
// to the ticket, what a person does to it meanwhile, and what survives a SIGKILL. The tracker is read from the fake's own state.
const ID = "site#1";
const SHA = "d".repeat(40);
const issue = (r: Rig) => readNet(r.net).issues[0]!;
const pull = (r: Rig) => readNet(r.net).pulls?.[0];
const events = (r: Rig, type: string): Record<string, unknown>[] => {
  if (!existsSync(join(r.home, "kiln.sqlite"))) return [];
  const s = reader(r);
  try { return s.listEvents(ID).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>); } finally { s.close(); }
};
const phases = (r: Rig): string[] => events(r, "ticket.phase").map((p) => String(p["phase"]));
const labeled = (r: Rig, label: string): number => issue(r).events.filter((e) => e.event === "labeled" && e.label === label).length;
const issueReads = (r: Rig): number => lines(r, "net.log").filter((l) => /GET api.github.com\/repos\/acme\/site\/issues\/1$/.test(l)).length;
const issueWrites = (r: Rig): string[] => lines(r, "net.log").filter((l) => /^(PATCH|POST|DELETE) api.github.com\/repos\/acme\/site\/issues\/1(\/labels.*)?$/.test(l));
const act = (r: Rig, a: PersonAct): void => personActs(r.net, [a]);

/** The draft PR the engine opened for the task, as GitHub holds it. (The way to it through the real Finalize is `finalize-process.test.ts`, which also checks the review phase.) */
async function withDraftPr(sc: Scenario = {}): Promise<Rig> {
  const r = await rig([1], sc);
  seedNet(r.net, [ticket(1, "Task number 1")], [{ number: 7, branch: "kiln/site-1", sha: "a".repeat(40), title: "Task number 1", draft: true, author: "kiln-app[bot]" }]);
  return r;
}
async function toReview(sc: Scenario = {}): Promise<{ r: Rig; c: Child }> {
  const r = await withDraftPr(sc);
  const c = start(r);
  await wait("PR_OPEN with the review phase written and the draft PR open", () => status(r, ID) === "PR_OPEN" && phases(r).at(-1) === "review" && pull(r) !== undefined, c);
  return { r, c };
}
/** Waits for a few more rounds of the engine against GitHub, so that "it did nothing" is not "it has not looked yet". */
async function quiet(r: Rig, c: Child): Promise<void> {
  const from = issueReads(r);
  await wait("the engine looked at the ticket again", () => issueReads(r) >= from + 4, c);
}
const restart = async (r: Rig, first: Child): Promise<Child> => {
  const died = await Promise.race([first.exit, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`the process did not die; err: ${first.err.join("").slice(-500)}`)), 30_000))]);
  assert.equal(died.signal, "SIGKILL");
  writeFileSync(join(r.net, "skew"), String(10 * 60_000));
  const before = lines(r, "net.log").length;
  const second = start(r);
  await wait("the second process asks GitHub", () => lines(r, "net.log").length > before, second);
  return second;
};

test("while the agent runs the ticket is `claimed`, with no ready label left", async () => {
  const r = await rig([1], { hold: true });
  const c = start(r);
  try {
    await wait("claimed", () => phases(r).includes("claimed"), c);
    assert.deepEqual(issue(r).labels, ["kiln:running"]);
    assert.equal(labeled(r, "kiln:running"), 1);
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

test("the draft PR: review label once; a label a person removes or adds by hand is not a command; a merge by a person without `Closes #N` is closed by the engine, recorded, and no cancel", async () => {
  const { r, c } = await toReview();
  try {
    assert.ok(issue(r).labels.includes("kiln:review") && !issue(r).labels.includes("kiln:ready") && !issue(r).labels.includes("kiln:running"), issue(r).labels.join());
    assert.equal(labeled(r, "kiln:review"), 1);
    const writes = issueWrites(r).length;
    act(r, { do: "unlabel", issue: 1, label: "kiln:review" });
    await wait("the person's change was applied", () => !issue(r).labels.includes("kiln:review"), c);
    act(r, { do: "label", issue: 1, label: "kiln:ready" });
    await quiet(r, c);
    assert.ok(!issue(r).labels.includes("kiln:review"), "the engine did not put the label back");
    assert.equal(labeled(r, "kiln:review"), 1, "one write of the review phase, never a loop");
    assert.equal(issueWrites(r).length, writes, "the engine wrote nothing to the ticket after the person's change");
    assert.ok(issue(r).labels.includes("kiln:ready"), "a readiness label is not touched");
    act(r, { do: "merge", pr: pull(r)!.number, sha: SHA });
    await wait("the engine closed the ticket and recorded it", () => events(r, "ticket.closed_by_engine").length === 1, c);
    const closed = issue(r);
    assert.deepEqual([closed.state, closed.stateReason, closed.closedBy], ["closed", "completed", "kiln-app[bot]"]);
    assert.deepEqual(events(r, "ticket.closed_by_engine"), [{ ticket: "https://github.com/acme/site/issues/1", at: closed.closedAt }]);
    assert.ok(!closed.labels.some((l) => ["kiln:review", "kiln:running", "kiln:blocked"].includes(l)), `no phase label is left: ${closed.labels.join()}`);
    await quiet(r, c);
    assert.notEqual(status(r, ID), "CANCELLED", "a close by the engine is no cancel");
    assert.equal(issueWrites(r).filter((l) => l.startsWith("PATCH")).length, 1, "one close");
    assert.deepEqual(phases(r).filter((p) => p !== "claimed"), ["review", "done"]);
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

test("a merge by a person WITH `Closes #N`: GitHub closes the ticket, the engine writes no close and no record, and the task is not cancelled", async () => {
  const { r, c } = await toReview();
  try {
    act(r, { do: "merge", pr: pull(r)!.number, sha: SHA, closes: 1 });
    await wait("the done phase", () => phases(r).at(-1) === "done", c);
    await quiet(r, c);
    assert.equal(issue(r).closedBy, "maint");
    assert.deepEqual(events(r, "ticket.closed_by_engine"), [], "a close by a person is not the engine's");
    assert.equal(issueWrites(r).filter((l) => l.startsWith("PATCH")).length, 0, "the engine did not close it again");
    assert.ok(!issue(r).labels.includes("kiln:review"), "the phase labels are gone");
    assert.notEqual(status(r, ID), "CANCELLED");
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

test("a person closes the ticket while its PR is open: CANCELLED, and the engine neither reopens the ticket nor writes a phase to it", async () => {
  const { r, c } = await toReview();
  try {
    const writes = issueWrites(r).length;
    act(r, { do: "close", issue: 1, reason: "completed" });
    await wait("CANCELLED", () => status(r, ID) === "CANCELLED", c);
    await new Promise((res) => setTimeout(res, 1500)); // some thirty ticks of 40 ms
    assert.equal(issue(r).state, "closed");
    assert.equal(issue(r).closedBy, "maint");
    assert.deepEqual(events(r, "ticket.closed_by_engine"), []);
    assert.deepEqual(issueWrites(r).slice(writes), [], "the engine wrote nothing to the ticket after the person's close");
    assert.deepEqual(phases(r).filter((p) => p !== "claimed"), ["review"], "no phase after the cancel");
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

test("BLOCKED shows the blocked label; a resume by a person brings back claimed and then review; the blocked label is gone", async () => {
  const r = await rig([1], { blockOnce: true });
  const c = start(r);
  try {
    await wait("BLOCKED with its phase", () => status(r, ID) === "BLOCKED" && phases(r).at(-1) === "blocked", c);
    assert.deepEqual(issue(r).labels, ["kiln:blocked"]);
    const s = Store.open(join(r.home, "kiln.sqlite"), { clock: () => new Date(), busyTimeoutMs: 5000 });
    try { step(s, ID, "resume", { blockedFrom: "RUNNING", blockedReason: "agent-blocked" }); } finally { s.close(); }
    await wait("PR_OPEN again with the review phase", () => status(r, ID) === "PR_OPEN" && phases(r).at(-1) === "review", c);
    assert.deepEqual(issue(r).labels, ["kiln:review"]);
    assert.ok(phases(r).indexOf("blocked") >= 0 && phases(r).indexOf("blocked") < phases(r).lastIndexOf("review"));
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

test("a ticket a person reopens after the engine closed it is not closed again, and its task stays MERGED", async () => {
  const { r, c } = await toReview();
  try {
    act(r, { do: "merge", pr: pull(r)!.number, sha: SHA });
    await wait("closed by the engine", () => events(r, "ticket.closed_by_engine").length === 1, c);
    act(r, { do: "reopen", issue: 1 });
    await wait("reopened", () => issue(r).state === "open", c);
    await new Promise((res) => setTimeout(res, 1500));
    assert.equal(issue(r).state, "open", "the engine does not close it again");
    assert.equal(issueWrites(r).filter((l) => l.startsWith("PATCH")).length, 1);
    assert.notEqual(status(r, ID), "CANCELLED");
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

for (const reason of ["completed", "not_planned"] as const) {
  test(`a person merges and closes the ticket as ${reason} at the same moment: the engine closes nothing, records nothing, and the task is MERGED, not cancelled`, async () => {
    const { r, c } = await toReview();
    try {
      personActs(r.net, [{ do: "merge", pr: pull(r)!.number, sha: SHA }, { do: "close", issue: 1, reason }]);
      await wait("the done phase", () => phases(r).at(-1) === "done", c);
      await new Promise((res) => setTimeout(res, 1000));
      assert.equal(status(r, ID), "MERGED");
      assert.deepEqual(events(r, "ticket.closed_by_engine"), []);
      assert.equal(issueWrites(r).filter((l) => l.startsWith("PATCH")).length, 0);
      assert.equal(issue(r).stateReason, reason);
      await stopAndExpect(c);
    } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
  });
}

for (const point of ["after-review-label", "before-close", "after-close"] as const) {
  test(`SIGKILL ${point}, then a new start through the real recovery: one phase write, one close, one record, and no CANCELLED`, async () => {
    const r = await withDraftPr({ killOnce: point });
    const first = start(r);
    let second: Child | undefined;
    try {
      if (point === "after-review-label") {
        second = await restart(r, first);
        await wait("the review phase is recorded after the restart", () => phases(r).at(-1) === "review", second);
        assert.equal(labeled(r, "kiln:review"), 1, "the label was not written twice");
      } else {
        await wait("PR_OPEN with the draft PR", () => status(r, ID) === "PR_OPEN" && phases(r).at(-1) === "review" && pull(r) !== undefined, first);
        act(r, { do: "merge", pr: pull(r)!.number, sha: SHA });
        second = await restart(r, first);
        await wait("the record of the close", () => events(r, "ticket.closed_by_engine").length >= 1, second);
        await wait("the done phase", () => phases(r).at(-1) === "done", second);
        await quiet(r, second);
        assert.equal(events(r, "ticket.closed_by_engine").length, 1, "one record, not two");
        assert.deepEqual(events(r, "ticket.closed_by_engine"), [{ ticket: "https://github.com/acme/site/issues/1", at: issue(r).closedAt }]);
        assert.equal(issue(r).events.filter((e) => e.event === "closed").length, 1, "one close");
        assert.notEqual(status(r, ID), "CANCELLED");
      }
      await stopAndExpect(second);
    } finally { first.proc.kill("SIGKILL"); second?.proc.kill("SIGKILL"); await r.cleanup(); }
  });
}
const engineKinds = (r: Rig): string[] => {
  const s = reader(r);
  try { return listEngineEvents(s, "site", 50).events.map((e) => e.kind); } finally { s.close(); }
};

test("the tracker is down for the writes, the process is killed and started again while it is still down: no write got through, one finding, no crash, and the phase comes when the tracker is back", async () => {
  const r = await withDraftPr();
  writeFileSync(join(r.net, "down"), "");
  const first = start(r);
  let second: Child | undefined;
  try {
    await wait("the tracker is reported down", () => existsSync(join(r.home, "kiln.sqlite")) && engineKinds(r).includes("finding.tracker-down"), first);
    assert.equal(labeled(r, "kiln:review"), 0, "nothing reached the ticket");
    assert.deepEqual(phases(r).filter((p) => p !== "claimed"), [], "and no marker was written for a write that failed");
    first.proc.kill("SIGKILL");
    const tried = issueWrites(r).length;
    second = await restart(r, first);
    await wait("the new process tried a write and was refused", () => issueWrites(r).length > tried, second);
    assert.equal(labeled(r, "kiln:review"), 0, "still down: still nothing");
    assert.equal(second.proc.exitCode, null, "it did not die of the outage");
    unlinkSync(join(r.net, "down"));
    await wait("the review phase after the tracker is back", () => phases(r).at(-1) === "review", second);
    assert.equal(labeled(r, "kiln:review"), 1, "written once");
    await wait("reported up", () => engineKinds(r).includes("finding.tracker-up"), second);
    await stopAndExpect(second);
  } finally { first.proc.kill("SIGKILL"); second?.proc.kill("SIGKILL"); await r.cleanup(); }
});

void T;
