import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { CASES } from "../state/table.cases.ts";
import { seedTask } from "../state/test-seed.ts";
import { ctxWith, task } from "../state/test-kit.ts";
import { TABLE, applyTransition, decide, taskView } from "../state/index.ts";
import type { DecideContext, TaskView } from "../state/index.ts";
import { FAILURE_CLASSES as STORE_CLASSES, Store } from "../store/index.ts";
import { BREAKER_EVENT_TYPES, evaluateBreaker, projectBreaker } from "./breaker.ts";
import { FAILURE_ACTIONS, FAILURE_CLASSES, isFailureClass } from "./table.ts";

// The events here are made by decide() and applyTransition() of engine/src/state/ on a real store, never by hand.
const dir = mkdtempSync(join(tmpdir(), "kiln-breaker-state-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const path = join(dir, "db.sqlite");
let tick = 0;
const store = Store.open(path, { clock: () => new Date(Date.UTC(2026, 0, 1) + tick++ * 1000) });
after(() => store.close());
let n = 0;

/** The seeded task has no runs (runs are reserved only by engine/src/budget/); the rows driven here do not depend on them. */
function seed(project: string, view: TaskView): string {
  const id = `T${n++}`;
  seedTask(store, path, id, project, view);
  return id;
}

/** decide, then applyTransition: the one way a state changes. Returns the failure class the transition wrote, if any. */
function drive(project: string, fromView: TaskView, event: string, ctx: DecideContext): { id: string; rowId: string; failureClass: string | undefined } {
  const view = { ...fromView, runs: 0 };
  const id = seed(project, view);
  const d = decide(view, { name: event }, ctx);
  assert.ok(d.kind === "transition", JSON.stringify(d));
  applyTransition(store, id, view, d);
  return { id, rowId: d.rowId, failureClass: d.failureClass };
}

const breaker = (project: string, threshold: number) => projectBreaker(store, project, threshold);

/** Ceilings turn rows into BLOCKED too; each reason with the class #140 gives it. */
const CEILINGS: { name: string; view: TaskView; event: string; ctx?: Partial<DecideContext>; fc: string; rowId: string }[] = [
  { name: "max-attempts", view: task("VERIFYING", { attempts: 9 }), event: "limit-check", fc: "verify", rowId: "ceiling-hit" },
  { name: "max-runs", view: task("VERIFYING", { maxRuns: 0 }), event: "limit-check", fc: "policy", rowId: "ceiling-hit" },
  { name: "max-infra", view: task("VERIFYING", { infra: 9 }), event: "limit-check", fc: "infra", rowId: "ceiling-hit" },
  { name: "max-merge-laps", view: task("MERGE_QUEUED", { mergeLaps: 10 }), event: "limit-check", fc: "conflict", rowId: "ceiling-hit" },
  { name: "budget", view: task("VERIFYING"), event: "limit-check", ctx: { budgetExhausted: true }, fc: "policy", rowId: "ceiling-hit" },
  { name: "reject at the limit", view: task("EVALUATING", { attempts: 8 }), event: "reject", fc: "evaluate", rowId: "ceiling:evaluator-reject" },
  { name: "rebase-conflict at the limit", view: task("MERGE_QUEUED", { attempts: 8 }), event: "rebase-conflict", fc: "conflict", rowId: "ceiling:rebase-conflict" },
];

test("every way to BLOCKED that decide() writes is read by the breaker with the class decide() wrote", () => {
  let k = 0;
  for (const c of CASES.filter((x) => x.to === "BLOCKED")) {
    const project = `row${k++}`;
    const w = drive(project, c.from, c.event, ctxWith(c.ctx));
    assert.ok(w.failureClass !== undefined && isFailureClass(w.failureClass), `${c.row}: class ${String(w.failureClass)} is known to the breaker`);
    const d = breaker(project, 1);
    if (c.from.state === "BLOCKED") assert.deepEqual(d, { status: "closed", streak: null }, `${c.row}: a re-block is not a failure`);
    else assert.ok(d.status === "open" && d.failureClass === w.failureClass && d.tasks[0] === w.id, `${c.row}: ${JSON.stringify(d)}`);
  }
  assert.ok(k > 20, "the cases cover many rows");
});

test("every ceiling reason ends in a class the breaker knows, and reads as that class", () => {
  let k = 0;
  for (const c of CEILINGS) {
    const project = `ceil${k++}`;
    const w = drive(project, c.view, c.event, ctxWith(c.ctx));
    assert.equal(w.failureClass, c.fc, c.name);
    assert.equal(w.rowId, c.rowId, c.name);
    const d = breaker(project, 1);
    assert.ok(d.status === "open" && d.failureClass === c.fc, `${c.name}: ${JSON.stringify(d)}`);
  }
});

test("every row of the table that ends in BLOCKED is driven above, and its class is one the breaker knows", () => {
  const driven = new Set([...CASES.filter((c) => c.to === "BLOCKED").map((c) => c.row), ...CEILINGS.map((c) => c.rowId)]);
  const rows = TABLE.filter((r) => r.to === "BLOCKED" || r.ceilingOnly);
  assert.ok(rows.length > 5);
  for (const r of rows) {
    assert.ok(driven.has(r.id), `row ${r.id} ends in BLOCKED and no case drives it`);
    if (r.failureClass !== null) assert.ok(isFailureClass(r.failureClass), `row ${r.id}: class ${r.failureClass}`);
  }
});

test("the classes of the store, of the state machine's table and of the breaker are one list", () => {
  assert.deepEqual([...STORE_CLASSES].sort(), [...FAILURE_CLASSES].sort());
  assert.deepEqual(Object.keys(FAILURE_ACTIONS).sort(), [...STORE_CLASSES].sort());
  for (const r of TABLE) if (r.failureClass !== null) assert.ok(FAILURE_CLASSES.includes(r.failureClass), `${r.id}: ${r.failureClass}`);
  assert.ok(BREAKER_EVENT_TYPES.includes("task.transition") && BREAKER_EVENT_TYPES.includes("task.blocked"));
});

/** A task that fails with `infra`: at the infra limit, an infra error blocks it. */
const infraBlock = (project: string): string => drive(project, task("PREPARING", { infra: 8 }), "infra-error", ctxWith({})).id;
/** A blocked task whose dependency was reverted (BLOCKED -> BLOCKED, class spec). */
function reblock(project: string, id: string): void {
  const t = store.getTask(id)!;
  const view = taskView(t);
  const d = decide(view, { name: "deps-unsatisfied" }, ctxWith({}));
  assert.ok(d.kind === "transition" && d.from === "BLOCKED" && d.to === "BLOCKED" && d.failureClass === "spec", JSON.stringify(d));
  applyTransition(store, id, view, d);
  assert.equal(store.listProjectEvents(project, ["task.transition"], 100).filter((e) => e.taskId === id).length >= 2, true);
}

test("a re-block in the middle of an infra streak neither breaks it nor counts: the next infra failure opens the breaker", () => {
  const p = "mid";
  const a = infraBlock(p);
  const b = infraBlock(p);
  assert.equal(breaker(p, 3).status, "closed");
  reblock(p, a);
  reblock(p, b);
  const before = breaker(p, 3);
  assert.deepEqual(before, { status: "closed", streak: { failureClass: "infra", tasks: 2 } }, "still two infra failures");
  const c = infraBlock(p);
  const d = breaker(p, 3);
  assert.ok(d.status === "open" && d.failureClass === "infra" && d.tasks.join() === [a, b, c].join(), JSON.stringify(d));
});

test("a re-block after a success does not start a failure streak", () => {
  const p = "after-success";
  const a = infraBlock(p);
  drive(p, task("EVALUATING"), "accept", ctxWith({}));
  reblock(p, a);
  assert.deepEqual(breaker(p, 3), { status: "closed", streak: null });
});

test("the differential: the same events with the re-blocks left out give the same answer", () => {
  const p = "diff";
  const ids = [infraBlock(p), infraBlock(p)];
  const withoutReblock = store.listProjectEvents(p, BREAKER_EVENT_TYPES, 100);
  for (const id of ids) reblock(p, id);
  const withReblock = store.listProjectEvents(p, BREAKER_EVENT_TYPES, 100);
  assert.ok(withReblock.length > withoutReblock.length);
  assert.deepEqual(evaluateBreaker(withReblock, 3, true), evaluateBreaker(withoutReblock, 3, true));
});

/** A person acts on a blocked task: resume to PR_OPEN, or a merge by hand. Written by decide() and applyTransition(). */
function personActs(project: string, id: string, event: string, ctx: Partial<DecideContext>): string {
  const view = taskView(store.getTask(id)!);
  const d = decide(view, { name: event }, ctxWith(ctx));
  assert.ok(d.kind === "transition" && d.from === "BLOCKED", JSON.stringify(d));
  applyTransition(store, id, view, d);
  return d.to;
}

test("a resume to PR_OPEN or a merge by hand of a blocked task is not a success: it neither resets nor starts a streak", () => {
  const p = "person";
  const a = infraBlock(p);
  const b = infraBlock(p);
  const c = infraBlock("elsewhere");
  assert.equal(personActs(p, a, "resume", { blockedFrom: "MERGE_QUEUED", blockedReason: "max-merge-laps" }), "PR_OPEN");
  assert.equal(personActs("elsewhere", c, "merged-externally", { hasOpenPr: true }), "MERGED");
  assert.deepEqual(breaker(p, 3), { status: "closed", streak: { failureClass: "infra", tasks: 2 } }, "the resume did not reset the two failures");
  assert.deepEqual(breaker("elsewhere", 3), { status: "closed", streak: { failureClass: "infra", tasks: 1 } }, "the merge by hand did not reset");
  const x = infraBlock(p);
  const d = breaker(p, 3);
  assert.ok(d.status === "open" && d.tasks.join() === [a, b, x].join(), JSON.stringify(d));
});
