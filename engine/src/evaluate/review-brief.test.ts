import assert from "node:assert/strict";
import { test } from "node:test";
import type { Task } from "../contract/index.ts";
import { buildReviewBrief } from "./review-brief.ts";

const task: Task = { task_id: "t#1", type: "feature", title: "T", objective: "O", acceptance_criteria: ["A"], verification: { required: ["V1"] }, readiness: "ready" };

test("the review brief shows the Allow lines of the engine as a fenced list with the rule, and nothing without lines", () => {
  assert.ok(!buildReviewBrief({ task, contractMd: "# c" }).includes("allow-lines"));
  assert.ok(!buildReviewBrief({ task, contractMd: "# c", allows: [] }).includes("allow-lines"));
  const some = buildReviewBrief({ task, contractMd: "# c", allows: ["plan#2: Allow: test_deleted src/a.test.ts"] });
  assert.match(some, /permission lines/);
  assert.match(some, /allow-lines/);
  assert.ok(some.includes("plan#2: Allow: test_deleted src/a.test.ts"));
});
