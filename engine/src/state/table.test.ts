import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "./decide.ts";
import { TABLE } from "./table.ts";
import { CASES } from "./table.cases.ts";
import { ctxWith, task, type Case } from "./test-kit.ts";
import { EVENTS, STATES, type DecideContext, type Stage, type State, type TaskView } from "./types.ts";

function freeze<T extends object>(o: T): T {
  return Object.freeze(Object.fromEntries(Object.entries(o))) as T;
}

function expected(c: Case) {
  const e: Record<string, unknown> = {
    kind: "transition", rowId: c.row, from: c.from.state, to: c.to, event: c.event, stage: c.stage ?? null, resumeStage: c.resume ?? null,
    attempts: c.attempts ?? 2, infra: c.infra ?? 3, mergeLaps: c.laps ?? 4, maxRuns: c.maxRuns ?? 10, actions: c.actions ?? [],
  };
  if (c.reason !== undefined) e.reason = c.reason;
  if (c.fc !== undefined) e.failureClass = c.fc;
  return e;
}

CASES.forEach((c, i) => {
  test(`row ${c.row}: ${c.from.state}${c.from.stage ? `[${c.from.stage}]` : ""} on ${c.event} -> ${c.to} (#${i})`, () => {
    const out = decide(freeze(c.from), { name: c.event }, freeze(ctxWith(c.ctx)));
    assert.deepEqual(out, expected(c));
  });
});

test("every row of the table has a case, and every case names a row of the table", () => {
  const ids = TABLE.map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, "row ids are unique");
  const used = new Set(CASES.map((c) => c.row).filter((r) => r !== "ceiling-hit" || true));
  assert.deepEqual([...used].filter((r) => !ids.includes(r)), []);
  assert.deepEqual(ids.filter((r) => !used.has(r)), []);
});

// What the spec table allows, by hand: event -> positions. RUNNING* is every stage.
const WITH_PR = ["QUEUED", "PREPARING", "RUNNING*", "VERIFYING", "EVALUATING", "PR_OPEN", "AWAIT_HUMAN", "MERGE_QUEUED", "BLOCKED"];
const PRE = ["PREPARING", "RUNNING*", "VERIFYING", "EVALUATING", "MERGE_QUEUED"];
const SETUP = ["PREPARING", "RUNNING[implement]", "EVALUATING"];
const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  "readiness-ok": ["INTAKE"], "readiness-fail": ["INTAKE"],
  "ticket-edited": ["INTAKE", "NEEDS_CLARIFICATION", ...WITH_PR, "MERGED", "LEARNING"],
  "claim": ["QUEUED"], "setup-ok": ["PREPARING"],
  "setup-fail-agent": SETUP, "setup-fail-infra": SETUP, "setup-fail-env": SETUP,
  "contract-agreed": ["RUNNING[plan]"], "contract-objected": ["RUNNING[plan]"],
  "replan": ["RUNNING[implement]"], "partial": ["RUNNING[implement]"], "done": ["RUNNING[implement]"],
  "blocked": ["RUNNING*"], "crash": ["RUNNING*"],
  "rebase-done": ["RUNNING[rebase]"], "rebase-next-conflict": ["RUNNING[rebase]"], "rebase-redo": ["RUNNING[rebase]"],
  "infra-error": ["PREPARING", "VERIFYING", "EVALUATING", "MERGE_QUEUED"],
  "verify-timeout": ["VERIFYING", "MERGE_QUEUED"], "verify-pass": ["VERIFYING"], "verify-fail": ["VERIFYING", "MERGE_QUEUED"],
  "accept": ["EVALUATING"], "reject": ["EVALUATING"], "evaluator-tampered": ["EVALUATING"],
  "limit-check": PRE, "policy-violation": PRE,
  "auto-merge-allowed": ["PR_OPEN"], "needs-human": ["PR_OPEN"], "review-allows": ["AWAIT_HUMAN"],
  "merged-externally": WITH_PR, "changes-requested": ["AWAIT_HUMAN", "PR_OPEN", "MERGE_QUEUED"], "pr-closed": WITH_PR,
  "merge-done": ["MERGE_QUEUED"], "merge-reevaluate": ["MERGE_QUEUED"], "review-not-allowed": ["MERGE_QUEUED"],
  "review-required": ["MERGE_QUEUED"], "merge-lap": ["MERGE_QUEUED"], "rebase-conflict": ["MERGE_QUEUED"],
  "head-diverged": WITH_PR, "learning-start": ["MERGED"], "reflect-finished": ["LEARNING"],
  "revert-detected": ["MERGED", "LEARNING", "DONE", "CANCELLED"],
  "resume": ["BLOCKED"], "abandon": ["BLOCKED"],
  "ticket-cancelled": ["INTAKE", "NEEDS_CLARIFICATION", ...WITH_PR],
  "deps-unsatisfied": ["INTAKE", "NEEDS_CLARIFICATION", "QUEUED", ...WITH_PR.slice(1)],
};

const STAGE_LIST: Stage[] = ["plan", "implement", "rebase"];
function positions(): TaskView[] {
  return STATES.flatMap((s) => (s === "RUNNING" ? STAGE_LIST.map((st) => task(s, { stage: st })) : [task(s)]));
}
const allowed = (t: TaskView, ev: string): boolean =>
  (ALLOWED[ev] ?? []).some((p) => p === t.state || p === `${t.state}*` || p === `${t.state}[${t.stage}]`);

test("the hand list of events is the event list of the machine", () => {
  assert.deepEqual([...Object.keys(ALLOWED)].sort(), [...EVENTS].sort());
});

test("a pair that is not in the table is refused, whatever the context", () => {
  const all = ctxWith({ everClaimed: true, depsSatisfied: true, skipsPlan: true, newStepsDone: true, oopsUsed: true, contractObjectedBefore: true, hasOpenPr: true, hasMergedEvent: true, blockedFrom: "MERGE_QUEUED", blockedReason: "head-diverged", budgetExhausted: true });
  let refused = 0;
  for (const t of positions()) {
    for (const ev of Object.keys(ALLOWED)) {
      if (allowed(t, ev)) continue;
      for (const ctx of [ctxWith(), all]) {
        const out = decide(t, { name: ev }, ctx);
        assert.equal(out.kind, "refused", `${t.state}[${t.stage}] ${ev}`);
        assert.equal(out.kind === "refused" && out.code, "no-such-transition");
        refused++;
      }
    }
  }
  assert.ok(refused === 1398, `checked ${refused} refused pairs`);
});

test("a pair that is in the table is never 'no such transition', and no context makes two rows tie", () => {
  const bools = ["everClaimed", "depsSatisfied", "skipsPlan", "newStepsDone", "oopsUsed", "contractObjectedBefore", "hasOpenPr", "closedByEngine", "hasMergedEvent", "budgetExhausted"] as const;
  for (const base of positions()) {
    for (const resumeStage of [null, "verify", "plan"] as const) {
      const t = base.state === "RUNNING" || base.state === "BLOCKED" || base.state === "PREPARING" ? { ...base, resumeStage } : base;
      for (const ev of Object.keys(ALLOWED).filter((e) => allowed(t, e))) {
        let transitions = 0;
        for (let m = 0; m < 1 << bools.length; m += 7) {
          for (const [blockedFrom, blockedReason] of [[null, null], ["MERGE_QUEUED", "head-diverged"], ["RUNNING", "x"]] as const) {
            const ctx: DecideContext = { ...ctxWith({ blockedFrom, blockedReason }), ...Object.fromEntries(bools.map((k, i) => [k, (m >> i & 1) === 1])) };
            const out = decide(t, { name: ev }, ctx); // throws if two rows of equal priority match
            assert.notEqual(out.kind === "refused" && out.code, "no-such-transition");
            if (out.kind === "transition") transitions++;
          }
        }
        assert.ok(transitions > 0, `${t.state}[${t.stage}] ${ev} never decides`);
      }
    }
  }
});

test("an unknown state, event, or malformed task or context is refused with its own code", () => {
  const code = (t: TaskView, ev: string, c = ctxWith()) => {
    const out = decide(t, { name: ev }, c);
    return out.kind === "refused" ? out.code : out.kind;
  };
  assert.equal(code({ ...task("QUEUED"), state: "ZOMBIE" }, "claim"), "unknown-state");
  assert.equal(code(task("QUEUED"), "teleport"), "unknown-event");
  assert.equal(code(task("RUNNING"), "crash"), "invalid-task");
  assert.equal(code({ ...task("PREPARING"), stage: "plan" }, "setup-ok"), "invalid-task");
  assert.equal(code(task("RUNNING", { stage: "deploy" }), "crash"), "invalid-task");
  assert.equal(code(task("PREPARING", { resumeStage: "later" }), "setup-ok"), "invalid-task");
  assert.equal(code(task("VERIFYING", { attempts: -1 }), "verify-pass"), "invalid-task");
  assert.equal(code(task("VERIFYING", { infra: 1.5 }), "verify-pass"), "invalid-task");
  assert.equal(code(task("VERIFYING"), "verify-pass", { ...ctxWith(), limits: { maxAttempts: 9, maxInfra: 9 } as never }), "invalid-context");
  assert.equal(code(task("VERIFYING"), "verify-pass", { ...ctxWith(), budgetExhausted: undefined as never }), "invalid-context");
  assert.equal(code(task("QUEUED"), "claim"), "guard-failed");
  assert.equal(code(task("INTAKE"), "ticket-edited", ctxWith({ everClaimed: true })), "guard-failed");
});

test("the detail of an event is kept, cut to 500 characters; the reason of a block never comes from it", () => {
  const out = decide(task("RUNNING", { stage: "plan" }), { name: "blocked", detail: "x".repeat(900) }, ctxWith());
  assert.equal(out.kind === "transition" && out.detail?.length, 500);
  assert.equal(out.kind === "transition" && out.reason, "agent-blocked");
  const none = decide(task("INTAKE"), { name: "readiness-ok" }, ctxWith());
  assert.equal(none.kind === "transition" && "detail" in none, false);
});

test("entering CANCELLED withdraws and closes; CANCELLED -> CANCELLED does not", () => {
  const cancels = CASES.filter((c) => c.to === "CANCELLED" && c.from.state !== "CANCELLED");
  assert.ok(cancels.length >= 20);
  for (const c of cancels) {
    const out = decide(c.from, { name: c.event }, ctxWith(c.ctx));
    assert.ok(out.kind === "transition" && out.actions.includes("withdraw-from-merge-queue") && out.actions.includes("close-open-pr"), `${c.row} ${c.from.state}`);
  }
  const stay = decide(task("CANCELLED"), { name: "revert-detected" }, ctxWith({ hasMergedEvent: true }));
  assert.ok(stay.kind === "transition" && !stay.actions.includes("close-open-pr"));
});

test("a state can only be left through the table: terminal states have no way out except the revert rows", () => {
  const out: State[] = ["DONE", "REVERTED", "CANCELLED"];
  for (const s of out) for (const ev of Object.keys(ALLOWED)) {
    const r = decide(task(s), { name: ev }, ctxWith({ hasMergedEvent: true }));
    if (r.kind === "transition") assert.ok((s === "DONE" || s === "CANCELLED") && ev === "revert-detected", `${s} ${ev}`);
  }
});

test("every transition into BLOCKED carries a reason and a failure class of spec 4.4; any other carries neither", () => {
  const classes = ["infra", "env", "verify", "evaluate", "spec", "conflict", "policy", "security"];
  let blocked = 0;
  for (const c of CASES) {
    const out = decide(c.from, { name: c.event }, ctxWith(c.ctx));
    assert.ok(out.kind === "transition");
    if (out.to === "BLOCKED") {
      blocked++;
      assert.ok(out.failureClass && classes.includes(out.failureClass), `${c.row}: ${String(out.failureClass)}`);
      assert.equal(typeof out.reason, "string", c.row);
    } else assert.deepEqual([out.failureClass, out.reason], [undefined, undefined], c.row);
  }
  assert.ok(blocked >= 16);
  const blockedRows = TABLE.filter((r) => r.to === "BLOCKED" && !r.ceilingOnly);
  assert.ok(blockedRows.length >= 8);
  for (const r of blockedRows) assert.ok(r.failureClass && r.reason, `row ${r.id} has no failure class or reason`);
});

test("spec gap, pinned: a task blocked in PR_OPEN or AWAIT_HUMAN resumes to PR_OPEN (the spec names a blocked stage only for the merge queue; these two have none)", () => {
  for (const from of ["PR_OPEN", "AWAIT_HUMAN", "MERGE_QUEUED"] as const) {
    const out = decide(task("BLOCKED"), { name: "resume" }, ctxWith({ blockedFrom: from }));
    assert.ok(out.kind === "transition" && out.to === "PR_OPEN" && out.rowId === "resume-post-pr", from);
  }
});

test("detail: sanitized, then redacted, then cut to 500 bytes at a character boundary", () => {
  const ev = (detail: string) => {
    const o = decide(task("RUNNING", { stage: "plan" }), { name: "blocked", detail }, ctxWith());
    assert.ok(o.kind === "transition");
    return o.detail;
  };
  assert.equal(ev("a\u001b[31mred\u001b[0m\u0007b\u202ec\u200bd"), "aredbcd");
  assert.equal(ev("token hunter2 end"), "token [redacted] end");
  assert.equal(ev("x".repeat(500)), "x".repeat(500));
  assert.equal(ev("x".repeat(501)), "x".repeat(500));
  // 166 three-byte characters are 498 bytes; one more would be 501, so it is cut whole
  assert.equal(ev("\u20ac".repeat(167)), "\u20ac".repeat(166));
  assert.equal(Buffer.byteLength(ev("\u{1F600}".repeat(200)) ?? ""), 500);
  // the secret is removed before the cut, so a cut cannot leave half of it
  assert.equal(ev("x".repeat(496) + "hunter2"), "x".repeat(496) + "[red");
  assert.equal(ev(" \u0000\u007f "), "  ");
});
