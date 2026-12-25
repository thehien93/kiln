import { test } from "node:test";
import assert from "node:assert/strict";
import { createStore, ValidationError } from "../src/store.mjs";

test("add stores a task that is not done", () => {
  const s = createStore();
  assert.deepEqual(s.add("write docs"), { id: 1, title: "write docs", done: false });
  assert.equal(s.list().length, 1);
});

test("add refuses an empty title and a title over 100 characters", () => {
  const s = createStore();
  assert.throws(() => s.add(""), ValidationError);
  assert.throws(() => s.add("x".repeat(101)), ValidationError);
  assert.equal(s.add("x".repeat(100)).title.length, 100);
});

test("markDone is idempotent and unknown ids give undefined", () => {
  const s = createStore();
  const { id } = s.add("a");
  assert.equal(s.markDone(id).done, true);
  assert.equal(s.markDone(id).done, true);
  assert.equal(s.markDone(99), undefined);
});

test("remove tells whether a task existed", () => {
  const s = createStore();
  const { id } = s.add("a");
  assert.equal(s.remove(id), true);
  assert.equal(s.remove(id), false);
});
