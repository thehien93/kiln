import assert from "node:assert/strict";
import { test } from "node:test";
import { manualClock, tempDb } from "../scheduler/testkit.ts";
import { StoreError } from "./errors.ts";
import { Store } from "./store.ts";

function open() {
  const db = tempDb("version");
  const store = Store.open(db.path, { clock: manualClock().now });
  return { store, done: () => { store.close(); db.cleanup(); } };
}

test("createVersion writes the row (INTAKE, version, hash) and its events together; a second call changes nothing", () => {
  const { store, done } = open();
  const input = { id: "p#1@v2", project: "p", maxRuns: 7, version: 2, ticketHash: "h", events: [{ type: "task.version_created", payload: { a: 1 } }, { type: "ticket.seen", payload: { hash: "h" } }] };
  const t = store.createVersion(input);
  assert.deepEqual([t.status, t.version, t.ticketHash, t.maxRuns, t.attempts, t.infra], ["INTAKE", 2, "h", 7, 0, 0]);
  assert.deepEqual(store.listEvents("p#1@v2").map((e) => e.type), ["task.version_created", "ticket.seen"]);
  const again = store.createVersion({ ...input, ticketHash: "other", events: [{ type: "x", payload: null }] });
  assert.equal(again.ticketHash, "h");
  assert.equal(store.listEvents("p#1@v2").length, 2);
  done();
});

test("createVersion refuses a version below 2 and a bad max_runs, and writes nothing", () => {
  const { store, done } = open();
  for (const bad of [{ version: 1 }, { version: 2.5 }, { maxRuns: -1 }]) {
    assert.throws(() => store.createVersion({ id: "p#1@v2", project: "p", maxRuns: 1, version: 2, ticketHash: "h", events: [], ...bad }), (e) => e instanceof StoreError && e.code === "INVALID_ARGUMENT");
  }
  assert.equal(store.getTask("p#1@v2"), undefined);
  done();
});

test("an event that fails to write rolls the row back too (one transaction)", () => {
  const { store, done } = open();
  assert.throws(() => store.createVersion({ id: "p#1@v2", project: "p", maxRuns: 1, version: 2, ticketHash: "h", events: [{ type: "ok", payload: 1 }, { type: undefined as unknown as string, payload: 1 }] }));
  assert.equal(store.getTask("p#1@v2"), undefined);
  assert.deepEqual(store.listEvents("p#1@v2"), []);
  done();
});
