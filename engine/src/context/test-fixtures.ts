import type { Handoff, Plan, Task } from "../contract/index.ts";
import type { BriefInput } from "./brief.ts";

export const TASK: Task = {
  task_id: "demo#1",
  type: "bugfix",
  title: "Fix RSVP encoding",
  objective: "Emoji names must survive the insert.",
  acceptance_criteria: ["Emoji names are stored intact", "Long names are accepted"],
  constraints: ["no schema change"],
  verification: { required: ["V1", "V2"] },
  readiness: "ready",
};

export const PLAN: Plan = {
  task_id: "demo#1",
  definition_of_done: "Emoji names round-trip.",
  steps: [
    { id: "plan#1", title: "Reproduce", description: "Write a failing test." },
    { id: "plan#2", title: "Fix", description: "Use utf8mb4." },
    { id: "plan#3", title: "Edge", description: "255 character names." },
  ],
  ac_map: [
    { ac_index: 1, verification: "e2e emoji test", step_ids: ["plan#1", "plan#2"] },
    { ac_index: 2, verification: "unit test with 255 chars", step_ids: ["plan#3"] },
  ],
};

export function handoff(runId: string, over: Partial<Handoff> = {}): Handoff {
  return {
    task_id: "demo#1", run_id: runId, stage: "implement", attempt: 1,
    agent: { runtime: "codex", model: "gpt-x" }, status: "partial", summary: "did a thing",
    completed_steps: [], next_steps: ["plan#2: fix"], files_touched: ["src/a.ts"], decisions: [], dead_ends: [],
    notes: [], open_questions: [], blocker: null, verify_ref: null, context_pointers: [], ...over,
  };
}

export function input(over: Partial<BriefInput> = {}): BriefInput {
  return {
    stage: "implement", runId: "r-0002", attempt: 1, baseSha: "a".repeat(40), task: TASK, contractMd: "# Contract\n- plan#1",
    progress: null, handoffs: [], lastVerify: null,
    skill: { path: "kit/skills/execute/SKILL.md", text: "You are the implementer. Do one step." },
    lessons: [], knowledgeIndex: "docs/INDEX.md", ...over,
  };
}
