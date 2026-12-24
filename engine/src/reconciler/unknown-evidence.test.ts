import assert from "node:assert/strict";
import { test } from "node:test";
import { step } from "../scheduler/testkit.ts";
import { TrackerError } from "../tracker/types.ts";
import { merged, openRead, rig, sha, ticket } from "./testkit.ts";
import type { Rig } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";

// Every destructive transition needs positive evidence. For each of them: a control run in which the evidence is
// there and the task changes (so the scenario can fail), then the same facts with every kind of failed read, in which
// the store (every task and every event) must be exactly as before.

const BRANCH = "kiln/proj-1";
const closedTicket = openRead({
  ticket: ticket({ open: false, stateReason: "not_planned", closedAt: "2026-02-01T00:00:00Z" }),
  closure: { open: false, closedAt: "2026-02-01T00:00:00Z", stateReason: "not_planned", viaCommit: false, closedBy: null },
});

type Fault = (url: string) => Response | undefined;
const NETWORK: [string, Fault][] = [
  ["network failure", () => { throw new TypeError("fetch failed"); }],
  ["404", () => new Response("{}", { status: 404 })],
  ["410", () => new Response("{}", { status: 410 })],
  ["403", () => new Response("{}", { status: 403 })],
  ["429", () => new Response("{}", { status: 429 })],
  ["500", () => new Response("{}", { status: 500 })],
  ["502", () => new Response("{}", { status: 502 })],
  ["200 that is not JSON", () => new Response("<html>", { status: 200 })],
  ["200 with a wrong shape", () => new Response(JSON.stringify([{ number: "x" }]), { status: 200 })],
  ["a full page", () => new Response(JSON.stringify(Array.from({ length: 100 }, () => ({}))), { status: 200 })],
];
const EMPTY_LIST: [string, Fault] = ["an empty list for a known PR", (u) => (u.includes("/pulls?") ? new Response("[]", { status: 200 }) : new Response("{}", { status: 404 }))];
const TRACKER: [string, Error][] = [
  ["a thrown error", new Error("boom")],
  ["a timeout", Object.assign(new Error("timed out"), { name: "TimeoutError" })],
  ["NOT_FOUND", new TrackerError("NOT_FOUND", "no such issue")],
  ["TRUNCATED", new TrackerError("TRUNCATED", "partial page")],
  ["UPSTREAM", new TrackerError("UPSTREAM", "502")],
];

interface Scenario {
  name: string;
  setup: (r: Rig) => void;
  /** What the control run must show. */
  changed: (r: Rig) => boolean;
  failure: "github" | "tracker" | "base" | "deps" | "docker";
}

function prTask(r: Rig, state: "PR_OPEN" | "BLOCKED" = "PR_OPEN"): void {
  r.task("proj#1", state, { claimed: true, pr: 101 });
  r.store.beginPush("proj", `refs/heads/${BRANCH}`, sha(2));
  r.store.promotePush("proj", `refs/heads/${BRANCH}`);
}

const SCENARIOS: Scenario[] = [
  { name: "PR merged by a person", failure: "github", setup: (r) => { prTask(r); r.github.addPr({ headRef: BRANCH, state: "closed", mergedAt: "2026-12-01T00:00:00Z", mergeSha: sha(9), mergedBy: "alice", headSha: sha(2) }); },
    changed: (r) => r.store.getTask("proj#1")?.status === "MERGED" },
  { name: "PR closed by a person", failure: "github", setup: (r) => { prTask(r); r.github.addPr({ headRef: BRANCH, state: "closed", headSha: sha(2) }); },
    changed: (r) => r.store.getTask("proj#1")?.status === "CANCELLED" },
  { name: "push by hand", failure: "github", setup: (r) => { prTask(r); r.github.addPr({ headRef: BRANCH, headSha: sha(5) }); },
    changed: (r) => r.store.getTask("proj#1")?.status === "BLOCKED" },
  { name: "ticket closed while BLOCKED (the PR cannot be read)", failure: "github", setup: (r) => { prTask(r, "BLOCKED"); r.github.addPr({ headRef: BRANCH, headSha: sha(2) }); r.state.reads.set("1", closedTicket); },
    changed: (r) => r.store.getTask("proj#1")?.status === "CANCELLED" },
  { name: "ticket closed while BLOCKED (the ticket cannot be read)", failure: "tracker", setup: (r) => { prTask(r, "BLOCKED"); r.github.addPr({ headRef: BRANCH, headSha: sha(2) }); r.state.reads.set("1", closedTicket); },
    changed: (r) => r.store.getTask("proj#1")?.status === "CANCELLED" },
  { name: "ticket edited after the claim", failure: "tracker", setup: (r) => { prTask(r); r.github.addPr({ headRef: BRANCH, headSha: sha(2) }); r.state.reads.set("1", openRead({ ticket: ticket({ title: "other" }) })); r.store.appendEvent({ taskId: "proj#1", type: "ticket.seen", payload: { hash: "old", gate: "g" } }); },
    changed: (r) => r.store.getTask("proj#1")?.status === "CANCELLED" },
  { name: "revert of the merge SHA", failure: "base", setup: (r) => { merged(r, "proj#1", "MERGED", sha(9)); r.state.commits = [{ sha: sha(500), message: `This reverts commit ${sha(9)}.` }]; },
    changed: (r) => r.store.getTask("proj#1")?.status === "REVERTED" },
  { name: "dependent of a reverted prerequisite", failure: "deps", setup: (r) => { merged(r, "proj#5", "MERGED", sha(9)); r.task("proj#1", "RUNNING"); r.state.deps.set("proj#1", ["proj#5"]); r.store.appendEvent({ taskId: "proj#5", type: "task.reverted", payload: { sha: sha(9) } }); step(r.store, "proj#5", "revert-detected"); r.store.appendEvent({ taskId: "proj#5", type: "reconciler.noted", payload: { key: `revert:${sha(9)}` } }); r.state.reads.set("1", openRead()); r.store.appendEvent({ taskId: "proj#1", type: "ticket.seen", payload: { hash: "c20a536914a9d2c395744d8a5775fe72143539ef310b4f382b4ec3a1478c2c8d", gate: "13ff18ddaec6cbc9cd83585baf1c3b73eb3e57584a1a14a3d976f76a207c54de" } }); },
    changed: (r) => r.store.getTask("proj#1")?.status === "BLOCKED" },
  { name: "slot without holder", failure: "docker", setup: (r) => { r.state.slots = ["s0"]; }, changed: (r) => r.log.includes("destroy s0") },
];

function inject(r: Rig, s: Scenario, kind: string): void {
  if (s.failure === "github") r.state.fetchFault = ([...NETWORK, EMPTY_LIST].find(([n]) => n === kind) as [string, Fault])[1];
  if (s.failure === "tracker") r.state.readFails = TRACKER.find(([n]) => n === kind)?.[1];
  if (s.failure === "base") r.state.baseFails = new Error(kind);
  if (s.failure === "deps") r.state.depsFail = new Error(kind);
  if (s.failure === "docker") r.state.listFails = true;
}

const kindsOf = (s: Scenario): string[] =>
  s.failure === "github" ? [...NETWORK, EMPTY_LIST].map(([n]) => n) : s.failure === "tracker" ? TRACKER.map(([n]) => n) : ["failed read"];

for (const s of SCENARIOS) {
  test(`control: with the evidence, "${s.name}" does change the task`, async () => {
    const r = rig();
    s.setup(r);
    for (let i = 0; i < 2; i++) await reconcileTick(r.deps);
    assert.ok(s.changed(r), "the scenario must be able to fail");
    r.cleanup();
  });

  test(`"${s.name}": no failed read is evidence (${kindsOf(s).length} kinds), the store is byte-identical`, async () => {
    for (const kind of kindsOf(s)) {
      const r = rig();
      s.setup(r);
      // The baseline of the ticket is taken before the fault, so the edit is a real edit.
      const before = r.snapshot();
      inject(r, s, kind);
      for (let i = 0; i < 2; i++) await reconcileTick(r.deps);
      assert.equal(r.snapshot(), before, kind);
      assert.ok(!s.changed(r), kind);
      r.cleanup();
    }
  });
}

test("a cancelled task's PR is not closed while the list of PRs cannot be read", async () => {
  const r = rig();
  prTask(r, "BLOCKED");
  step(r.store, "proj#1", "abandon");
  r.github.addPr({ headRef: BRANCH, headSha: sha(2) });
  r.state.fetchFault = () => new Response("{}", { status: 500 });
  await reconcileTick(r.deps);
  assert.equal(r.github.prs[0]?.state, "open");
  assert.ok(!r.store.listEvents("proj#1").some((e) => e.type.startsWith("pr.close")));
  r.state.fetchFault = undefined;
  await reconcileTick(r.deps);
  assert.equal(r.github.prs[0]?.state, "closed");
  r.cleanup();
});
