#!/usr/bin/env node
// A stand-in for `claude -p` for push-retry.docker.test.ts: it finishes all five steps in one run and writes nothing else.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const brief = readFileSync(0, "utf8");
const label = /Run (r-\d{4}), stage/.exec(brief)?.[1] ?? "r-0000";
const taskId = /task_id: (\S+)/.exec(brief)?.[1] ?? "none#0";
const out = (e) => process.stdout.write(`${JSON.stringify(e)}\n`);

mkdirSync("/work/src", { recursive: true });
for (const s of [1, 2, 3, 4, 5]) writeFileSync(`/work/src/step${s}.txt`, `step ${s}\n`);
const handoff = {
  task_id: taskId, run_id: label, stage: "implement", attempt: 1, agent: { runtime: "claude", model: "fake-model" },
  status: "done", summary: "all five", completed_steps: ["plan#1", "plan#2", "plan#3", "plan#4", "plan#5"], next_steps: [],
  files_touched: [], decisions: [], dead_ends: [], notes: [], open_questions: [], blocker: null, verify_ref: null, context_pointers: [],
};
const sid = "00000000-0000-4000-8000-000000000001";
out({ type: "system", subtype: "init", session_id: sid });
out({ type: "result", subtype: "success", is_error: false, session_id: sid, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 }, structured_output: handoff });
