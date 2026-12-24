import assert from "node:assert/strict";
import { test } from "node:test";
import { baseTaskId, depsSatisfied, type DepEvent } from "./deps.ts";

const merged = (taskId: string, mergeSha: string, builtOn: string[] = []): DepEvent => ({
  taskId, type: "task.merged", payload: { mergeSha, prHeadSha: "h", builtOn, by: "human" },
});
const reverted = (taskId: string, sha: string): DepEvent => ({ taskId, type: "task.reverted", payload: { sha } });

test("no dependency is satisfied; a dependency with no merge event is not", () => {
  assert.equal(depsSatisfied([], []), true);
  assert.equal(depsSatisfied(["p#1"], []), false);
});

test("a merge of the prerequisite satisfies it, whatever the state of that task (state is never read)", () => {
  assert.equal(depsSatisfied(["p#1"], [merged("p#1", "a1")]), true);
  assert.equal(depsSatisfied(["p#1"], [merged("p#2", "a1")]), false);
});

test("a revert of the merge SHA ends it", () => {
  assert.equal(depsSatisfied(["p#1"], [merged("p#1", "a1"), reverted("p#1", "a1")]), false);
});

test("the revert event may sit on any task: it is about the SHA", () => {
  assert.equal(depsSatisfied(["p#1"], [merged("p#1", "a1"), reverted("other#9", "a1")]), false);
});

test("spec example: v1 merged (a1), v2 merged on top (a2, builtOn a1), a1 reverted => not satisfied", () => {
  const ev = [merged("p#1", "a1"), merged("p#1@v2", "a2", ["a1"]), reverted("p#1", "a1")];
  assert.equal(depsSatisfied(["p#1"], ev), false);
});

test("spec example: v1 reverted before v2 merged (builtOn empty) => v2's merge satisfies it", () => {
  const ev = [merged("p#1", "a1"), reverted("p#1", "a1"), merged("p#1@v2", "a2", [])];
  assert.equal(depsSatisfied(["p#1"], ev), true);
});

test("one effective merge among versions is enough; a reverted v2 leaves v1", () => {
  const ev = [merged("p#1", "a1"), merged("p#1@v2", "a2", []), reverted("p#1@v2", "a2")];
  assert.equal(depsSatisfied(["p#1"], ev), true);
});

test("every dependency must be satisfied", () => {
  const ev = [merged("p#1", "a1")];
  assert.equal(depsSatisfied(["p#1", "p#2"], ev), false);
  assert.equal(depsSatisfied(["p#1", "p#2"], [...ev, merged("p#2", "b1")]), true);
});

test("a merged event that does not parse never satisfies; a revert without a sha changes nothing", () => {
  const bad: DepEvent[] = [
    { taskId: "p#1", type: "task.merged", payload: null },
    { taskId: "p#1", type: "task.merged", payload: { mergeSha: "", builtOn: [] } },
    { taskId: "p#1", type: "task.merged", payload: { mergeSha: "a1" } },
    { taskId: "p#1", type: "task.merged", payload: { mergeSha: "a1", builtOn: [1] } },
  ];
  assert.equal(depsSatisfied(["p#1"], bad), false);
  assert.equal(depsSatisfied(["p#1"], [merged("p#1", "a1"), { taskId: "p#1", type: "task.reverted", payload: {} }]), true);
});

test("an engine merge without acVerifiedPatchId is not a merge (closed by default); with it, or by a person, it is", () => {
  const engine = (extra: object): DepEvent => ({ taskId: "p#1", type: "task.merged", payload: { mergeSha: "a1", prHeadSha: "h", builtOn: [], by: "engine", ...extra } });
  assert.equal(depsSatisfied(["p#1"], [engine({})]), false);
  assert.equal(depsSatisfied(["p#1"], [engine({ acVerifiedPatchId: "" })]), false);
  assert.equal(depsSatisfied(["p#1"], [engine({ acVerifiedPatchId: "pid1" })]), true);
  assert.equal(depsSatisfied(["p#1"], [merged("p#1", "a1")]), true, "a person's merge follows spec 3");
  const unknownBy: DepEvent = { taskId: "p#1", type: "task.merged", payload: { mergeSha: "a1", builtOn: [], by: "robot" } };
  assert.equal(depsSatisfied(["p#1"], [unknownBy]), false);
});

test("baseTaskId strips only a trailing @vN", () => {
  assert.equal(baseTaskId("p#1@v12"), "p#1");
  assert.equal(baseTaskId("p#1"), "p#1");
  assert.equal(baseTaskId("a@v2#3"), "a@v2#3");
});
