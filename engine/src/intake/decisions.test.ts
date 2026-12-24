import assert from "node:assert/strict";
import { test } from "node:test";
import { decideTicketClosed, decideTicketEdit } from "./decisions.ts";
import type { DecideClosedInput, DecideEditInput } from "./decisions.ts";
import { IntakeError } from "./errors.ts";
import { TASK_STATES, TERMINAL_STATES } from "./types.ts";
import type { TaskStateName } from "./types.ts";

const URL_ = "https://github.com/acme/site/issues/42";
const AT = "2026-12-05T08:30:01Z";
const closed = (over: Partial<{ closedAt: string; stateReason: string | null; viaCommit: boolean }> = {}) =>
  ({ open: false as const, closedAt: AT, stateReason: "completed", viaCommit: false, closedBy: { login: "maintainer", person: true }, ...over });
const closedIn = (over: Partial<DecideClosedInput> = {}): DecideClosedInput => ({
  state: "RUNNING", ticketUrl: URL_, closure: closed(), engineClosures: [], taskPrMerged: false, closeTrusted: true, ...over,
});
const cancelled = (reason: string) => ({ action: "cancel", event: "ticket-cancelled", to: "CANCELLED", reason });

const NON_TERMINAL = TASK_STATES.filter((s) => !TERMINAL_STATES.includes(s) && s !== "MERGED" && s !== "LEARNING");

test("a ticket closed by a person cancels the task in every state before the merge", () => {
  for (const state of NON_TERMINAL) assert.deepEqual(decideTicketClosed(closedIn({ state })), cancelled("closed-by-person"), state);
});

test("a ticket the engine closed does not cancel the task; the engine is known by its own record, not by who the actor is", () => {
  const record = [{ ticket: URL_, at: AT }];
  for (const state of NON_TERMINAL) {
    assert.deepEqual(decideTicketClosed(closedIn({ state, engineClosures: record })), { action: "ignore", reason: "closed-by-engine" }, state);
  }
});

test("the record is matched on ticket AND time: engine closes, a person reopens and closes again, and the task is cancelled", () => {
  const record = [{ ticket: URL_, at: AT }];
  assert.deepEqual(decideTicketClosed(closedIn({ engineClosures: record, closure: closed({ closedAt: "2026-12-05T09:00:00Z" }) })), cancelled("closed-by-person"));
  assert.deepEqual(decideTicketClosed(closedIn({ engineClosures: [{ ticket: "https://github.com/acme/site/issues/43", at: AT }] })), cancelled("closed-by-person"));
  assert.deepEqual(decideTicketClosed(closedIn({ engineClosures: [] })), cancelled("closed-by-person"));
});

test("with the maintainer's key the engine and the maintainer are one login: the actor decides nothing, the record does", () => {
  // The decision input has no actor field at all. The two cases below differ only in the record, as they do on GitHub
  // when both closes carry the same login.
  const engine = decideTicketClosed(closedIn({ engineClosures: [{ ticket: URL_, at: AT }] }));
  const maintainerByHand = decideTicketClosed(closedIn({ engineClosures: [{ ticket: URL_, at: "2026-12-05T08:00:00Z" }] }));
  assert.equal(engine.action, "ignore");
  assert.equal(maintainerByHand.action, "cancel");
  assert.ok(!("actor" in closedIn()) && !("actor" in closed()), "no actor is read");
});

test("closed as not planned cancels, also when the engine's record matches; so does any reason but completed", () => {
  const record = [{ ticket: URL_, at: AT }];
  assert.deepEqual(decideTicketClosed(closedIn({ closure: closed({ stateReason: "not_planned" }) })), cancelled("not-planned"));
  assert.deepEqual(decideTicketClosed(closedIn({ closure: closed({ stateReason: "not_planned" }), engineClosures: record })), cancelled("not-planned"));
  for (const stateReason of ["duplicate", "reopened", null, "something-new"]) {
    assert.deepEqual(decideTicketClosed(closedIn({ closure: closed({ stateReason }), engineClosures: record })), cancelled("closed-by-person"), String(stateReason));
  }
});

test("a close by the merge of the task's own PR is not a cancel; the same close without that merge is", () => {
  const viaPr = closed({ viaCommit: true });
  assert.deepEqual(decideTicketClosed(closedIn({ closure: viaPr, taskPrMerged: true })), { action: "ignore", reason: "closed-by-merge" });
  assert.deepEqual(decideTicketClosed(closedIn({ closure: viaPr, taskPrMerged: false })), cancelled("closed-by-person"));
  assert.deepEqual(decideTicketClosed(closedIn({ closure: closed({ viaCommit: false }), taskPrMerged: true })), cancelled("closed-by-person"));
  assert.deepEqual(decideTicketClosed(closedIn({ closure: closed({ viaCommit: true, stateReason: "not_planned" }), taskPrMerged: true })), cancelled("not-planned"));
});

test("an open ticket, a merged task and a finished task are never cancelled by this row", () => {
  assert.deepEqual(decideTicketClosed(closedIn({ closure: { open: true } })), { action: "none", reason: "open" });
  for (const state of ["MERGED", "LEARNING"] as TaskStateName[]) assert.deepEqual(decideTicketClosed(closedIn({ state })), { action: "ignore", reason: "already-merged" }, state);
  for (const state of TERMINAL_STATES) assert.deepEqual(decideTicketClosed(closedIn({ state })), { action: "none", reason: "terminal" }, state);
});

const edit = (over: Partial<DecideEditInput> = {}): DecideEditInput => ({
  state: "QUEUED", claimed: false, version: 1, storedHash: "h1", currentHash: "h1", storedGate: "g1", currentGate: "g1", trusted: true, ...over,
});

test("before the first claim an edit re-runs intake in the SAME version, in INTAKE, NEEDS_CLARIFICATION and QUEUED", () => {
  for (const state of ["INTAKE", "NEEDS_CLARIFICATION", "QUEUED"] as TaskStateName[]) {
    for (const version of [1, 3]) {
      assert.deepEqual(decideTicketEdit(edit({ state, version, currentHash: "h2" })), { action: "reintake", event: "ticket-edited", everClaimed: false, to: "INTAKE", version }, `${state} v${version}`);
    }
  }
});

test("before the first claim a change of the gate labels re-runs the gate too: the allow label on a ticket that waits is seen", () => {
  assert.deepEqual(decideTicketEdit(edit({ state: "NEEDS_CLARIFICATION", currentGate: "g2" })), { action: "reintake", event: "ticket-edited", everClaimed: false, to: "INTAKE", version: 1 });
  assert.deepEqual(decideTicketEdit(edit({ state: "NEEDS_CLARIFICATION" })), { action: "none" });
});

test("after a claim only a change of the text cancels and starts the next version; the gate labels never do", () => {
  for (const state of NON_TERMINAL) {
    assert.deepEqual(decideTicketEdit(edit({ state, claimed: true, currentHash: "h2" })), { action: "cancel-and-reintake", event: "ticket-edited", everClaimed: true, to: "CANCELLED", nextVersion: 2 }, state);
    assert.deepEqual(decideTicketEdit(edit({ state, claimed: true, currentGate: "g2" })), { action: "none" }, state);
  }
  assert.equal((decideTicketEdit(edit({ state: "BLOCKED", claimed: true, version: 4, currentHash: "h2" })) as { nextVersion: number }).nextVersion, 5);
});

test("a QUEUED task that was claimed before (after request-changes) is claimed: the edit goes to the next version, not the same one", () => {
  assert.equal(decideTicketEdit(edit({ state: "QUEUED", claimed: true, currentHash: "h2" })).action, "cancel-and-reintake");
});

test("after the merge an edit only gives a signal; a finished task ignores it", () => {
  for (const state of ["MERGED", "LEARNING"] as TaskStateName[]) assert.deepEqual(decideTicketEdit(edit({ state, claimed: true, currentHash: "h2" })), { action: "signal", reason: "edited-after-merge" }, state);
  for (const state of TERMINAL_STATES) assert.deepEqual(decideTicketEdit(edit({ state, claimed: true, currentHash: "h2" })), { action: "none" }, state);
});

test("nothing changed means nothing to do; impossible input is refused, not guessed", () => {
  assert.deepEqual(decideTicketEdit(edit({ claimed: true })), { action: "none" });
  assert.throws(() => decideTicketEdit(edit({ state: "RUNNING", claimed: false, currentHash: "h2" })), (e: unknown) => e instanceof IntakeError && e.code === "INVALID_INPUT");
  for (const version of [0, -1, 1.5, Number.NaN]) assert.throws(() => decideTicketEdit(edit({ version, currentHash: "h2" })), (e: unknown) => e instanceof IntakeError);
});

test("after a claim an edit by an account without write access neither cancels nor makes a version: a signal only, in every state", () => {
  for (const state of NON_TERMINAL) {
    assert.deepEqual(decideTicketEdit(edit({ state, claimed: true, currentHash: "h2", trusted: false })), { action: "signal", reason: "untrusted-edit" }, state);
  }
  assert.deepEqual(decideTicketEdit(edit({ state: "MERGED", claimed: true, currentHash: "h2", trusted: false })), { action: "signal", reason: "edited-after-merge" });
  assert.deepEqual(decideTicketEdit(edit({ state: "RUNNING", claimed: true, trusted: false })), { action: "none" });
});

test("before a claim trust does not change the decision: intake itself refuses an untrusted ticket", () => {
  assert.equal(decideTicketEdit(edit({ currentHash: "h2", trusted: false })).action, "reintake");
  assert.equal(decideTicketEdit(edit({ currentGate: "g2", trusted: false })).action, "reintake");
});

test("a close by a stranger (the author of their own ticket) never cancels work, whatever the reason; a trusted closer still does", () => {
  for (const stateReason of ["completed", "not_planned", "duplicate", null]) {
    assert.deepEqual(decideTicketClosed(closedIn({ closure: closed({ stateReason }), closeTrusted: false })), { action: "ignore", reason: "untrusted-closer" }, String(stateReason));
    assert.equal(decideTicketClosed(closedIn({ closure: closed({ stateReason }), closeTrusted: true })).action, "cancel", String(stateReason));
  }
  // an explained close stays explained, trusted or not
  assert.deepEqual(decideTicketClosed(closedIn({ engineClosures: [{ ticket: URL_, at: AT }], closeTrusted: false })), { action: "ignore", reason: "closed-by-engine" });
  assert.deepEqual(decideTicketClosed(closedIn({ closure: closed({ viaCommit: true }), taskPrMerged: true, closeTrusted: false })), { action: "ignore", reason: "closed-by-merge" });
});
