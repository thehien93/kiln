import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveLimits } from "../contract/index.ts";
import type { Project } from "../contract/index.ts";
import { pause, resume } from "../run/switches.ts";
import { queued } from "../scheduler/testkit.ts";
import { listEngineEvents } from "../store/index.ts";
import type { Store } from "../store/index.ts";
import { dispatchGates } from "./gates.ts";
import { makeReporter } from "./report.ts";
import { makeKit } from "./testkit.ts";

function setup(limits: NonNullable<Project["limits"]> = {}) {
  const k = makeKit();
  const home = mkdtempSync(join(tmpdir(), "kiln-gates-"));
  const rep = makeReporter({ store: k.store, project: "p", redact: (t) => t, line: () => undefined });
  const gates = dispatchGates({ store: k.store, project: "p", home, limits: resolveLimits({ limits }), clock: () => new Date("2026-12-25T10:00:00Z"), redact: (t) => t, rep });
  queued(k.store, { id: "p#1", project: "p", maxRuns: 5 });
  queued(k.store, { id: "other#1", project: "other", maxRuns: 5 });
  return { k, home, gates, task: k.store.getTask("p#1")!, foreign: k.store.getTask("other#1")! };
}
const kinds = (s: Store) => listEngineEvents(s, "p", 20).events.map((e) => e.kind).reverse();

test("a task of another project is never dispatched by this engine", () => {
  const { gates, foreign } = setup();
  const v = gates.mayDispatch(foreign);
  assert.equal(v.allow, false);
  assert.match((v as { reason: string }).reason, /this engine runs p/);
});

test("pause stops the dispatch while the process runs, resume lets it go on, and the change is an engine event", () => {
  const { k, home, gates, task } = setup();
  assert.deepEqual(gates.mayDispatch(task), { allow: true });
  assert.equal(gates.isPaused("p"), false);
  pause(home, "p", new Date(), "me");
  assert.equal(gates.isPaused("p"), true);
  assert.equal(gates.isPaused("other"), false, "a pause of project p says nothing about another project");
  assert.deepEqual(gates.mayDispatch(task), { allow: false, reason: "paused by pause.p" });
  gates.mayDispatch(task);
  resume(home, "p");
  assert.deepEqual(gates.mayDispatch(task), { allow: true });
  assert.deepEqual(kinds(k.store), ["dispatch.stopped", "dispatch.resumed"], "one event per change, not one per poll");
});

test("a pause of the whole engine stops it too", () => {
  const { home, gates, task } = setup();
  pause(home, undefined, new Date(), "me");
  assert.equal(gates.isPaused("p"), true);
  assert.equal((gates.mayDispatch(task) as { allow: boolean }).allow, false);
});

test("a spent daily budget stops the dispatch with its reason", () => {
  const { k, gates, task } = setup({ daily_budget_usd: 0.00001 });
  const v = gates.mayDispatch(task) as { allow: boolean; reason: string };
  assert.equal(v.allow, false);
  assert.match(v.reason, /^daily_budget:/);
  assert.match(listEngineEvents(k.store, "p").events[0]!.text, /daily_budget/);
});

test("an open breaker stops the dispatch with its notice, and a reset by a person lets it go on", () => {
  const { k, gates, task } = setup();
  for (const id of ["p#a", "p#b", "p#c"]) {
    k.store.createTask({ id, project: "p", maxRuns: 1 });
    k.store.appendEvent({ taskId: id, type: "task.blocked", payload: { reason: "env_error", failure_class: "env" } });
  }
  const v = gates.mayDispatch(task) as { allow: boolean; reason: string };
  assert.equal(v.allow, false);
  assert.match(v.reason, /^breaker-open/);
  k.store.appendEvent({ taskId: "p#a", type: "human.intervention", payload: { kind: "breaker_reset", by: "me" } });
  assert.deepEqual(gates.mayDispatch(task), { allow: true });
});
