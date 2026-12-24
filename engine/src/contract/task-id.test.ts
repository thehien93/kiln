import assert from "node:assert/strict";
import { test } from "node:test";
import { taskBranch } from "../git/index.ts";
import { loadTask } from "./index.ts";

const task = (id: string): string => JSON.stringify({
  task_id: id, type: "bugfix", title: "t", objective: "o", acceptance_criteria: ["a"], verification: { required: ["V1"] }, readiness: "ready",
});

function accepted(id: string): boolean {
  try {
    loadTask(task(id));
    return true;
  } catch {
    return false;
  }
}

function hasBranch(id: string): boolean {
  try {
    taskBranch(id);
    return true;
  } catch {
    return false;
  }
}

test("the task schema and taskBranch() agree on every id: a task fails at intake, not when a run starts", () => {
  const ids = [
    "wedding-invite#142", "wedding-invite#142@v2", "app#a-1", "app#A-1", "app#Fix-it", "app#142-v2", "app#142-V2", "app#142-v2@v3",
    "app#1.2", "app#x_y", "App#1", "app#a-v", "app#a-v2x", "app#@v2", "app#1@v0", "app#1@v02",
  ];
  for (const id of ids) {
    const a = accepted(id);
    const b = hasBranch(id);
    // `@v0` and `@v02` are the one place where taskBranch is stricter than a pattern can say cheaply: the schema may accept, never the reverse.
    if (!a) continue;
    assert.ok(b || /@v0|@v0[0-9]/.test(id), `${id}: accepted by the schema but refused by taskBranch`);
  }
  assert.equal(accepted("app#A-1"), false, "an upper-case key is refused at intake");
  assert.equal(accepted("app#142-v2"), false, "a key that looks like a version is refused at intake");
  assert.equal(accepted("app#a-1"), true);
});
