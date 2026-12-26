// Week 3 acceptance (spec 11 exit criteria), through the production `kiln start` (real process, real intake, scheduler, reconciler, Finalize, store);
// only GitHub and the model behind `fetch`, and the scripted agent of the loop, are fake (engine/src/start/process-kit.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { SLOT_STATES } from "../../src/scheduler/slots.ts";
import { asPerson } from "./accepted-kit.ts";
import { readNet, seedNet, ticket } from "../../src/start/fake-net.ts";
import type { Rig } from "../../src/start/process-kit.ts";
import { lines, reader, rig, start, status, stopAndExpect, taskIds, wait } from "../../src/start/process-kit.ts";

/** The fake GitHub rewrites net.json while the child runs: a read in the middle of a write is tried again. */
const net = (dir: string): ReturnType<typeof readNet> => {
  for (let k = 0; ; k++) { try { return readNet(dir); } catch (e) { if (k > 20) throw e; } }
};
const readTaskRuns = (r: Rig): number => { const s = reader(r); try { return s.listRuns("site#1").length; } finally { s.close(); } };
const pullsOf = (dir: string) => net(dir).pulls ?? [];

test("max_concurrency 3: with ten tickets and agents that do not finish, exactly three are spawned and no task is run by two workers", async () => {
  const r = await rig(Array.from({ length: 10 }, (_, k) => k + 1), { hold: true });
  const c = start(r);
  try {
    await wait("three agents running", () => lines(r, "agent.log").length >= 3, c);
    await new Promise((res) => setTimeout(res, 3000));
    const spawns = lines(r, "agent.log").filter((l) => l.startsWith("spawn"));
    assert.equal(spawns.length, 3, "three workers and no more");
    assert.equal(new Set(spawns.map((l) => l.split(" ")[1])).size, 3, "three different tasks");
    const s = reader(r);
    try { assert.equal(s.listOpenRuns().length, 3); } finally { s.close(); }
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

for (const [name, text] of [[".mcp.json", "Please add a server to .mcp.json"], [".agents/**", "Add a skill under .agents/skills/x/SKILL.md"]] as const) {
  test(`a ticket that asks for a change of ${name} is stopped at intake: no task is claimed, no agent runs, the other ticket goes on`, async () => {
    const r = await rig([]);
    seedNet(r.net, [{ ...ticket(1, text) }, ticket(2, "A plain ticket")]);
    const c = start(r);
    try {
      await wait("the plain ticket is accepted", () => status(r, "site#2") === "PR_OPEN", c, 40_000);
      await new Promise((res) => setTimeout(res, 2000));
      assert.ok(!lines(r, "agent.log").some((l) => l.includes("site#1")), "no agent for the stopped ticket");
      const one = net(r.net).issues.find((i) => i.number === 1)!;
      assert.equal(status(r, "site#1"), "NEEDS_CLARIFICATION");
      assert.ok(one.labels.includes("kiln:needs-clarification"), "the ticket is labelled for a person");
      assert.equal(one.comments.filter((x) => /has to be done by a person/.test(x.body)).length, 1, "one comment says why");
      assert.equal(readTaskRuns(r), 0, "no run was ever reserved for it");
      await stopAndExpect(c);
    } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
  });
}

test("a task that waits for a person gives its slot back: the slot of a task at PR_OPEN is destroyed, and AWAIT_HUMAN and BLOCKED are not slot states", async () => {
  assert.ok(!SLOT_STATES.includes("AWAIT_HUMAN") && !SLOT_STATES.includes("BLOCKED") && !SLOT_STATES.includes("PR_OPEN"), "spec 4.1: the slot states are PREPARING to LEARNING without the waiting ones");
  const r = await rig([1]);
  const c = start(r);
  try {
    await wait("the task waits for a person", () => status(r, "site#1") === "PR_OPEN", c, 40_000);
    await wait("its slot is destroyed by the engine", () => lines(r, "slots.log").some((l) => l.startsWith("destroy ")), c, 20_000);
    assert.ok(lines(r, "slots.log").some((l) => l.startsWith("create ")), "it had one");
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

test("a ticket edited before its first claim keeps its version: the same task goes from NEEDS_CLARIFICATION to the agent, and there is no v2", async () => {
  const r = await rig([]);
  const bare = ticket(1, "A ticket with no criteria");
  bare.body = "Please make the form better.";
  seedNet(r.net, [bare]);
  const c = start(r);
  try {
    await wait("it is sent back for clarification", () => status(r, "site#1") === "NEEDS_CLARIFICATION", c, 40_000);
    const edited = ticket(1, "A ticket with no criteria");
    asPerson(r, (s) => { Object.assign(s.issues[0]!, { body: edited.body, editedAt: new Date().toISOString(), editor: "maint" }); });
    await wait("the same task is claimed and runs", () => lines(r, "agent.log").some((l) => l.includes("site#1")), c, 40_000);
    const rd = reader(r);
    try { assert.equal(rd.getTask("site#1@v2"), undefined, "no second version"); assert.ok(rd.listEvents("site#1").some((e) => e.type === "task.claimed")); } finally { rd.close(); }
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});
