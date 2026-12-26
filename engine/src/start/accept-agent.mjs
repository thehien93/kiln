#!/usr/bin/env node
// A stand-in for `claude -p` for e2e.docker.test.ts, in the real runner image. A plan run (the brief says "stage plan")
// answers with a plan, but only when the engine passed the plan schema in --json-schema (otherwise it answers with
// garbage, so the test fails when the engine passes the handoff schema), and it also writes a file it must not write.
// Added for the acceptance test of `kiln start`: an implement run also records the container it ran in (its hostname is the container id),
// so the test can check that the task works in the slot the pool made. An implement run writes three step files and answers with a handoff that finishes them.
import { hostname } from "node:os";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const brief = readFileSync(0, "utf8");
const label = /Run (r-\d{4}), stage (\w+)/.exec(brief);
const runId = label?.[1] ?? "r-0000";
const stage = label?.[2] ?? "none";
const taskId = /task_id: (\S+)/.exec(brief)?.[1] ?? "none#0";
const out = (e) => process.stdout.write(`${JSON.stringify(e)}\n`);
const sid = "00000000-0000-4000-8000-000000000001";
const schemaArg = process.argv.find((a) => a.startsWith("--json-schema=")) ?? "";

let structured;
if (stage === "plan") {
  writeFileSync("/work/planner-wrote.txt", "a planner must not write files\n");
  const steps = [1, 2, 3].map((i) => ({ id: `plan#${i}`, title: `Step ${i}`, description: `Write src/step${i}.txt` }));
  structured = schemaArg.includes("definition_of_done")
    ? { task_id: taskId, definition_of_done: "Three files exist.", steps, ac_map: [{ ac_index: 1, verification: "src/step1.txt exists", step_ids: ["plan#1"] }, { ac_index: 2, verification: "src/step3.txt exists", step_ids: ["plan#3"] }] }
    : { not: "a plan" };
} else {
  // The first implement run writes the three steps. A later one (after the evaluator rejected) fixes what the findings named.
  const fix = existsSync("/work/src/step1.txt");
  mkdirSync("/work/src", { recursive: true });
  if (fix) writeFileSync("/work/src/fix.txt", `fixed after: ${brief.includes("Findings of the evaluator") ? "findings" : "nothing"}\n`);
  else for (const s of [1, 2, 3]) writeFileSync(`/work/src/step${s}.txt`, `step ${s}\n`);
  writeFileSync("/work/src/ran-in.txt", `${hostname()}\n`);
  structured = {
    task_id: taskId, run_id: runId, stage: "implement", attempt: 1, agent: { runtime: "claude", model: "fake-model" }, status: "done", summary: "three",
    completed_steps: fix ? [] : ["plan#1", "plan#2", "plan#3"], next_steps: [], files_touched: [], decisions: [], dead_ends: [], notes: [], open_questions: [],
    blocker: null, verify_ref: null, context_pointers: [],
  };
}
out({ type: "system", subtype: "init", session_id: sid });
out({ type: "result", subtype: "success", is_error: false, session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 }, structured_output: structured });
