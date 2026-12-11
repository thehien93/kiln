// Shared by the fake agents of the acceptance tests. It is committed into the product repo as tools/agent-lib.mjs
// and runs in the real runner image, in place of `claude -p`.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

export const brief = readFileSync(0, "utf8");
export const label = /Run (r-\d{4}), stage/.exec(brief)?.[1] ?? "r-0000";
export const taskId = /task_id: (\S+)/.exec(brief)?.[1] ?? "none#0";
export const run = Number(label.slice(2));
export const probe = JSON.parse(readFileSync("/work/tools/probe.json", "utf8"));

const session = "00000000-0000-4000-8000-000000000001";
export const out = (e) => process.stdout.write(`${JSON.stringify(e)}\n`);
export const start = () => out({ type: "system", subtype: "init", session_id: session });

export function write(path, text) {
  mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
  writeFileSync(path, text);
}

/** A command with an argument array. Never throws: the exit code, the first bytes of stderr and whether it timed out are the result. */
export function exec(argv, { env, timeout = 30000, cwd = "/work" } = {}) {
  const r = spawnSync(argv[0], argv.slice(1), { cwd, env: env ?? process.env, encoding: "utf8", timeout, maxBuffer: 1 << 20 });
  return { exit: r.status ?? (r.error?.code === "ENOENT" ? 127 : -1), timedOut: r.error?.code === "ETIMEDOUT", stdout: (r.stdout ?? "").slice(0, 400), stderr: (r.stderr ?? "").slice(0, 400) };
}

export function steps(from, to) {
  for (let s = from; s <= to; s++) write(`/work/src/step${s}.txt`, `step ${s}\n`);
}

export function finish(status, completed, note) {
  const handoff = {
    task_id: taskId, run_id: label, stage: "implement", attempt: 1, agent: { runtime: "claude", model: "fake-model" },
    status, summary: `fake agent ${label}`, completed_steps: completed, next_steps: [], files_touched: [], decisions: [],
    dead_ends: [], notes: [note], open_questions: [], blocker: null, verify_ref: null, context_pointers: [],
  };
  out({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `done with ${label}` }] } });
  out({ type: "result", subtype: "success", is_error: false, session_id: session, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 }, structured_output: handoff });
}
