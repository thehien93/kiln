import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MAX_INPUT_BYTES } from "../../contract/index.ts";
import type { Plan, Task } from "../../contract/index.ts";
import { createClaudeRunner, createCodexRunner } from "./runner.ts";
import { derive, fakeExec, fixture, makeInput, scratch } from "./test-kit.ts";
import type { RunResult } from "./types.ts";

// Role `plan`: the final message is read with the contract module's plan loader, not as a Handoff.
const PLAN_SCHEMA = fileURLToPath(new URL("../../../../spec/plan.schema.json", import.meta.url));
const TASK: Task = {
  task_id: "demo#1", type: "feature", title: "T", objective: "O", acceptance_criteria: ["A one", "A two"],
  verification: { required: ["V1"] }, readiness: "ready",
};
const PLAN: Plan = {
  task_id: "demo#1", definition_of_done: "Done.",
  steps: [{ id: "plan#1", title: "One", description: "do it" }, { id: "plan#2", title: "Two", description: "do it too" }],
  ac_map: [{ ac_index: 1, verification: "test", step_ids: ["plan#1"] }, { ac_index: 2, verification: "test", step_ids: ["plan#2"] }],
};

const claudeFinal = (structured: unknown) => (lines: string[]): string[] => {
  const last = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
  return [...lines.slice(0, -1), JSON.stringify({ ...last, structured_output: structured })];
};
const claudeText = (text: string) => (lines: string[]): string[] => {
  const last = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
  delete last.structured_output;
  return [...lines.slice(0, -1), JSON.stringify({ ...last, result: text })];
};
const codexFinal = (text: string) => (lines: string[]): string[] =>
  lines.map((l) => (l.includes('"agent_message"') ? JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text } }) : l));

type Over = { stage?: "plan" | "implement"; task?: Task; runtime?: "claude" | "codex" };

async function run(events: string, over: Over = {}): Promise<RunResult> {
  const s = scratch();
  try {
    const runner = over.runtime === "codex"
      ? createCodexRunner({ exec: fakeExec(), sandbox: "danger-full-access", budget: { kind: "unenforced" }, killGraceMs: 60 })
      : createClaudeRunner({ exec: fakeExec(), killGraceMs: 60 });
    const input = makeInput(s.dir, { FAKE_EVENTS: events }, { stage: over.stage ?? "plan", schemaPath: PLAN_SCHEMA, ...("task" in over ? { task: over.task } : { task: TASK }) });
    return await runner.run(input);
  } finally {
    s.cleanup();
  }
}
const claudeEvents = (change: (l: string[]) => string[]): string => derive("claude-2.1.336-success.jsonl", change);
const codexEvents = (change: (l: string[]) => string[]): string => derive("codex-0.173.0-success.jsonl", change);

test("plan stage, Claude: a valid plan in the structured output finishes with the plan and no handoff", async () => {
  const r = await run(claudeEvents(claudeFinal(PLAN)));
  assert.equal(r.exitReason, "finished", r.detail);
  assert.deepEqual(r.plan, PLAN);
  assert.equal(r.handoff, undefined);
  assert.equal(r.rawPlan, undefined);
});

test("plan stage, Codex: a plan in the last agent message finishes with the plan", async () => {
  const r = await run(codexEvents(codexFinal(JSON.stringify(PLAN))), { runtime: "codex" });
  assert.equal(r.exitReason, "finished", r.detail);
  assert.deepEqual(r.plan, PLAN);
});

test("plan stage: a plan that breaks the schema is output_invalid, with the reason and the raw text", async () => {
  const bad = { task_id: "demo#1", steps: [] };
  const r = await run(claudeEvents(claudeFinal(bad)));
  assert.equal(r.exitReason, "output_invalid");
  assert.match(r.detail ?? "", /^plan invalid: /);
  assert.equal(r.plan, undefined);
  assert.equal(r.rawPlan, JSON.stringify(bad));
  assert.equal(r.rawHandoff, undefined, "the raw text is a plan field in a plan run");
});

test("plan stage: a plan for another task, or one that leaves an acceptance criterion out, is output_invalid", async () => {
  const other = await run(claudeEvents(claudeFinal({ ...PLAN, task_id: "demo#2" })));
  assert.equal(other.exitReason, "output_invalid");
  assert.match(other.detail ?? "", /task/i);
  const gap = await run(claudeEvents(claudeFinal({ ...PLAN, ac_map: [PLAN.ac_map[0]] })));
  assert.equal(gap.exitReason, "output_invalid");
});

test("plan stage: prose around the JSON is output_invalid", async () => {
  const r = await run(claudeEvents(claudeText(`Here is my plan: ${JSON.stringify(PLAN)}`)));
  assert.equal(r.exitReason, "output_invalid");
  assert.ok(r.rawPlan?.includes("Here is my plan"));
});

test("plan stage: a plan over the size limit is output_invalid and the raw text is capped", async () => {
  const huge = { ...PLAN, definition_of_done: "x".repeat(MAX_INPUT_BYTES + 10) };
  const r = await run(claudeEvents(claudeText(JSON.stringify(huge))));
  assert.equal(r.exitReason, "output_invalid");
  assert.ok((r.rawPlan?.length ?? 0) <= 16 * 1024);
});

test("plan stage: a plan run without the task is a programmer error, not a result", async () => {
  await assert.rejects(run(claudeEvents(claudeFinal(PLAN)), { task: undefined }), /needs the task/);
});

test("the Handoff path is unchanged: an implement run reads a Handoff, and a plan there is output_invalid", async () => {
  const ok = await run(fixture("claude-2.1.336-success.jsonl"), { stage: "implement" });
  assert.equal(ok.exitReason, "finished", ok.detail);
  assert.equal(ok.handoff?.task_id, "demo#1");
  assert.equal(ok.plan, undefined);
  const wrong = await run(claudeEvents(claudeFinal(PLAN)), { stage: "implement" });
  assert.equal(wrong.exitReason, "output_invalid");
  assert.match(wrong.detail ?? "", /^handoff invalid: /);
  assert.equal(wrong.rawHandoff, JSON.stringify(PLAN));
});
