import assert from "node:assert/strict";
import { test } from "node:test";
import { openRead, rig, sha, ticket } from "./testkit.ts";
import type { Rig } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";

// Every duty that names PR_OPEN is checked for AWAIT_HUMAN (#216): the same facts give the same end in both states. The merge and close by a person,
// the reverted prerequisite and the phase of the ticket have their cases for AWAIT_HUMAN in pr-duty, deps-duty, revert-duty and phase-duty tests.
const BRANCH = "kiln/proj-1";
const status = (r: Rig) => r.store.getTask("proj#1")?.status;
const edited = () => openRead({ ticket: ticket({ title: "A new title" }) });

async function waiting(state: "PR_OPEN" | "AWAIT_HUMAN"): Promise<Rig> {
  const r = rig();
  r.task("proj#1", state, { claimed: true, pr: 101 });
  r.store.beginPush("proj", `refs/heads/${BRANCH}`, sha(2));
  r.store.promotePush("proj", `refs/heads/${BRANCH}`);
  r.github.addPr({ headRef: BRANCH, headSha: sha(2), draft: state === "PR_OPEN" });
  r.state.reads.set("1", openRead());
  await reconcileTick(r.deps);
  return r;
}

for (const state of ["PR_OPEN", "AWAIT_HUMAN"] as const) {
  test(`${state}: a person pushes to the branch: BLOCKED (head-diverged)`, async () => {
    const r = await waiting(state);
    r.github.prs[0]!.headSha = sha(7);
    await reconcileTick(r.deps);
    assert.equal(status(r), "BLOCKED");
    r.cleanup();
  });
  test(`${state}: the ticket is edited: v1 CANCELLED, v2 in INTAKE, the PR closed`, async () => {
    const r = await waiting(state);
    r.state.reads.set("1", edited());
    for (let i = 0; i < 3; i++) await reconcileTick(r.deps);
    assert.equal(status(r), "CANCELLED");
    assert.equal(r.store.getTask("proj#1@v2")?.status, "INTAKE");
    assert.equal(r.github.prs[0]?.state, "closed");
    r.cleanup();
  });
  test(`${state}: a person closes the ticket as not planned: CANCELLED`, async () => {
    const r = await waiting(state);
    r.state.reads.set("1", openRead({ ticket: ticket({ open: false, stateReason: "not_planned", closedAt: "2026-02-01T00:00:00Z" }), closure: { open: false, closedAt: "2026-02-01T00:00:00Z", stateReason: "not_planned", viaCommit: false, closedBy: null } }));
    for (let i = 0; i < 2; i++) await reconcileTick(r.deps);
    assert.equal(status(r), "CANCELLED");
    r.cleanup();
  });
}
