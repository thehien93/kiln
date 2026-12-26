import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { personActs, readNet, seedNet, ticket } from "./fake-net.ts";
import type { PersonAct } from "./fake-net.ts";
import { lines, reader, rig, start, status, stopAndExpect, wait } from "./process-kit.ts";
import type { Child, Rig, Scenario } from "./process-kit.ts";

// #216 through the real `kiln start` process, GitHub at the HTTP edge (fake-net.ts): a finished draft PR becomes ready for review, its task waits for a person (AWAIT_HUMAN),
// the person merges, and every kill between the two effects ends in the same place. The agent and Finalize of the task are scripted (start-child.ts `finished`):
// what they leave in the store is what the reconciler reads; the PR itself is in the fake GitHub as the engine opened it, a draft.
const ID = "site#1";
const SHA = "e".repeat(40);
const pull = (r: Rig) => readNet(r.net).pulls?.[0];
const readyWrites = (r: Rig): number => lines(r, "ready.log").length;
const act = (r: Rig, a: PersonAct): void => personActs(r.net, [a]);
const events = (r: Rig, type: string): Record<string, unknown>[] => {
  if (!existsSync(join(r.home, "kiln.sqlite"))) return [];
  const s = reader(r);
  try { return s.listEvents(ID).filter((e) => e.type === type).map((e) => e.payload as Record<string, unknown>); } finally { s.close(); }
};
const issueReads = (r: Rig): number => lines(r, "net.log").filter((l) => /GET api.github.com\/repos\/acme\/site\/issues\/1$/.test(l)).length;

async function withFinishedPr(sc: Scenario = {}, sha = SHA): Promise<Rig> {
  const r = await rig([1], { ...sc, finished: { pr: 7, sha: SHA } });
  seedNet(r.net, [ticket(1, "Task number 1")], [{ number: 7, branch: "kiln/site-1", sha, title: "Task number 1", draft: true, wasDraft: true, author: "kiln-app[bot]" }]);
  return r;
}
async function quiet(r: Rig, c: Child): Promise<void> {
  const from = issueReads(r);
  await wait("the engine looked at the ticket again", () => issueReads(r) >= from + 4, c);
}

test("ticket, draft PR, ready for review, AWAIT_HUMAN, a person merges, MERGED: the PR is marked ready once and the review phase is written", async () => {
  const r = await withFinishedPr();
  const c = start(r);
  try {
    await wait("AWAIT_HUMAN", () => status(r, ID) === "AWAIT_HUMAN", c);
    assert.equal(pull(r)!.draft, false, "ready for review");
    assert.equal(pull(r)!.wasDraft, true, "it was opened as a draft");
    assert.equal(readyWrites(r), 1);
    await wait("the review phase", () => readNet(r.net).issues[0]!.labels.includes("kiln:review"), c);
    await quiet(r, c);
    assert.equal(readyWrites(r), 1, "never marked ready twice");
    act(r, { do: "merge", pr: 7, sha: SHA });
    await wait("MERGED", () => status(r, ID) === "MERGED", c);
    assert.equal(events(r, "task.merged").length, 1);
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

test("a person who turns the PR back into a draft starts no loop of writes: the task stays AWAIT_HUMAN and the engine marks nothing again", async () => {
  const r = await withFinishedPr();
  const c = start(r);
  try {
    await wait("AWAIT_HUMAN", () => status(r, ID) === "AWAIT_HUMAN", c);
    act(r, { do: "draft", pr: 7 });
    await wait("the person's change was applied", () => pull(r)?.draft === true, c);
    await quiet(r, c);
    assert.equal(pull(r)!.draft, true);
    assert.equal(readyWrites(r), 1);
    assert.equal(status(r, ID), "AWAIT_HUMAN");
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

test("a person marked the PR ready before the engine did: no write to GitHub, no error, and the task waits for a person", async () => {
  const r = await withFinishedPr();
  act(r, { do: "ready", pr: 7 });
  const c = start(r);
  try {
    await wait("AWAIT_HUMAN", () => status(r, ID) === "AWAIT_HUMAN", c);
    assert.equal(readyWrites(r), 0);
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

test("SIGKILL right after the PR was marked ready and before the transition, then a new start: AWAIT_HUMAN, and the PR was marked ready once", async () => {
  const r = await withFinishedPr({ killOnce: "after-ready" });
  const first = start(r);
  let second: Child | undefined;
  try {
    const died = await Promise.race([first.exit, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`the process did not die; err: ${first.err.join("").slice(-500)}`)), 30_000))]);
    assert.equal(died.signal, "SIGKILL");
    assert.equal(status(r, ID), "PR_OPEN", "the transition was not made");
    assert.equal(pull(r)!.draft, false, "the PR is ready");
    writeFileSync(join(r.net, "skew"), String(10 * 60_000));
    second = start(r);
    await wait("AWAIT_HUMAN after the restart", () => status(r, ID) === "AWAIT_HUMAN", second);
    assert.equal(readyWrites(r), 1, "the second process wrote nothing to the PR");
    await stopAndExpect(second);
  } finally { first.proc.kill("SIGKILL"); second?.proc.kill("SIGKILL"); await r.cleanup(); }
});

test("a PR whose head is not the head the engine pushed and the evaluator accepted is not marked ready, and the task is not moved", async () => {
  const r = await withFinishedPr({}, "f".repeat(40));
  const c = start(r);
  try {
    await wait("the engine looked at the PR", () => events(r, "pr.linked").length === 1, c);
    await quiet(r, c);
    assert.equal(pull(r)!.draft, true);
    assert.equal(readyWrites(r), 0);
    assert.notEqual(status(r, ID), "AWAIT_HUMAN");
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});
