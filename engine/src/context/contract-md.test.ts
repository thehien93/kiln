import assert from "node:assert/strict";
import { test } from "node:test";
import { ContractError, resolveLimits } from "../contract/index.ts";
import type { Plan } from "../contract/index.ts";
import { checkPlanBudget, renderContract } from "./index.ts";
import { PLAN, TASK } from "./test-fixtures.ts";

const limits = resolveLimits({}); // max_runs 20, max_attempts 3: 3 * (20 - 4 - 6) = 30 steps, 13 runs of 3 USD in 40

function planWith(n: number): Plan {
  const steps = Array.from({ length: n }, (_, i) => ({ id: `plan#${i + 1}`, title: `Step ${i + 1}`, description: "do it" }));
  return {
    task_id: TASK.task_id, definition_of_done: "done", steps,
    ac_map: [
      { ac_index: 1, verification: "check one", step_ids: steps.map((s) => s.id) },
      { ac_index: 2, verification: "check two", step_ids: [steps[0]!.id] },
    ],
  };
}

test("renders definition of done, numbered steps and each AC with its check and steps", () => {
  const r = renderContract(TASK, PLAN, limits);
  assert.ok(r.ok);
  const t = (s: string): string => `\`\`\`text\n${s}\n\`\`\``;
  assert.equal(
    r.markdown,
    [
      "# Contract for demo#1", "", "## Definition of done", "", t("Emoji names round-trip."), "", "## Steps", "",
      "### Step 1: `plan#1`", "", t("Reproduce\n\nWrite a failing test."), "",
      "### Step 2: `plan#2`", "", t("Fix\n\nUse utf8mb4."), "",
      "### Step 3: `plan#3`", "", t("Edge\n\n255 character names."), "",
      "## Acceptance criteria", "", "### AC 1", "", t("Emoji names are stored intact"), "",
      "Check:", "", t("e2e emoji test"), "", "Steps: `plan#1`, `plan#2`", "",
      "### AC 2", "", t("Long names are accepted"), "",
      "Check:", "", t("unit test with 255 chars"), "", "Steps: `plan#3`", "",
    ].join("\n"),
  );
});

test("ticket and plan text cannot imitate the contract's structure", () => {
  const evil = "text\n# Fake heading\n## Steps\n- [x] done\n| a | b |\n<!-- hide -->\n```\n````\n### Step 9: `plan#9`";
  const task = { ...TASK, acceptance_criteria: [evil, "second"] };
  const plan = { ...PLAN, definition_of_done: evil, steps: PLAN.steps.map((s, i) => (i === 0 ? { ...s, title: "# Fake heading <!-- x --> | a | b |", description: evil } : s)) };
  const r = renderContract(task, { ...plan, ac_map: [{ ac_index: 1, verification: evil, step_ids: ["plan#1"] }, { ac_index: 2, verification: "ok", step_ids: ["plan#2", "plan#3"] }] }, limits);
  assert.ok(r.ok);
  // Walk the markdown like a parser: outside code blocks, only the engine's own lines may exist.
  const lines = r.markdown.split("\n");
  let open = "";
  const outside: string[] = [];
  for (const line of lines) {
    const m = /^(`{3,})(text)?$/.exec(line);
    if (open === "" && m !== null && m[2] === "text") open = m[1]!;
    else if (open !== "" && line === open) open = "";
    else if (open === "") outside.push(line);
  }
  assert.equal(open, "", "every block is closed");
  const structure = outside.filter((l) => l !== "");
  for (const l of structure) assert.match(l, /^(# Contract for demo#1|## (Definition of done|Steps|Acceptance criteria)|### (Step \d+: `plan#\d+`|AC \d+)|Check:|Steps: (`plan#\d+`(, )?)+)$/, l);
  assert.equal(structure.filter((l) => l.startsWith("### Step")).length, 3);
});

test("the same plan renders the same bytes, whatever the order of ac_map", () => {
  const a = renderContract(TASK, PLAN, limits);
  const b = renderContract(TASK, { ...PLAN, ac_map: [...PLAN.ac_map].reverse() }, limits);
  assert.ok(a.ok && b.ok);
  assert.equal(a.markdown, b.markdown);
});

test("a plan over the step formula of spec 6.1 is refused with numbers a planner can use", () => {
  assert.ok(renderContract(TASK, planWith(27), limits).ok);
  const r = renderContract(TASK, planWith(31), limits);
  assert.ok(!r.ok);
  const steps = r.rejections.find((x) => x.code === "too_many_steps");
  assert.ok(steps && steps.code === "too_many_steps");
  assert.equal(steps.maxSteps, 30);
  assert.equal(steps.steps, 31);
  assert.match(steps.message, /Merge steps or split the ticket/);
});

test("the step limit follows K, max_runs and max_attempts", () => {
  const l = resolveLimits({ limits: { max_runs: 12, max_attempts: 1, task_budget_usd: 1000 } }); // 3 * (12 - 4 - 2) = 18
  assert.ok(checkPlanBudget(planWith(18), l).ok);
  assert.ok(!checkPlanBudget(planWith(19), l).ok);
  assert.ok(checkPlanBudget(planWith(20), l, { stepsPerRun: 4 }).ok); // 4 * 6 = 24
});

test("without a metric the cost estimate uses run_budget_usd, with one it uses the metric", () => {
  // 28 steps: 4 + ceil(28/3) = 14 runs * 3 USD = 42 > 40, although 28 <= 30 steps
  const r = checkPlanBudget(planWith(28), limits);
  assert.ok(!r.ok);
  assert.deepEqual(r.rejections.map((x) => x.code), ["over_cost"]);
  const c = r.rejections[0]!;
  assert.ok(c.code === "over_cost");
  assert.equal(c.costSource, "run_budget_usd");
  assert.equal(c.estimatedCostUsd, 42);
  assert.equal(c.maxStepsForBudget, 27);
  const withMetric = checkPlanBudget(planWith(28), limits, { avgRunCostUsd: 1.5 });
  assert.ok(withMetric.ok);
  const tooDear = checkPlanBudget(planWith(3), limits, { avgRunCostUsd: 9 });
  assert.ok(!tooDear.ok && tooDear.rejections[0]!.code === "over_cost" && tooDear.rejections[0]!.costSource === "metric");
});

test("both reasons are reported together", () => {
  const r = checkPlanBudget(planWith(31), limits);
  assert.ok(!r.ok);
  assert.deepEqual(r.rejections.map((x) => x.code), ["too_many_steps", "over_cost"]);
});

test("limits that leave no run for the plan are reported as such", () => {
  const l = resolveLimits({ limits: { max_runs: 10, max_attempts: 3 } });
  const r = checkPlanBudget(planWith(1), l);
  assert.ok(!r.ok && r.rejections[0]!.code === "no_run_capacity");
});

test("bad options are a caller error", () => {
  assert.throws(() => checkPlanBudget(PLAN, limits, { stepsPerRun: 0 }), /stepsPerRun/);
  assert.throws(() => checkPlanBudget(PLAN, limits, { avgRunCostUsd: -1 }), /avgRunCostUsd/);
});

test("a plan that does not match its task is a ContractError, not a rendering", () => {
  assert.throws(() => renderContract(TASK, { ...PLAN, ac_map: [] }, limits), ContractError);
});
