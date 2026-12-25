// A stand-in for `claude -p` inside the REAL eval container (the engine's `evaluateHead` test seam). It goes to the running app
// like a browser would, then answers with the verdict the plan asks for: plan[n-1] is "accept", "reject" or "edit" (it changes a
// file of its checkout, which the engine must catch). It is copied to /home/kiln/fake.mjs next to /home/kiln/fake-mode.json.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

const { n, plan } = JSON.parse(readFileSync("/home/kiln/fake-mode.json", "utf8"));
const brief = readFileSync(0, "utf8");
const mode = plan[n - 1] ?? "accept";
const head = execFileSync("git", ["-C", "/work", "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
let body = "UNREACHABLE";
for (const port of [3001, 3000]) {
  try { body = await (await fetch(`http://kiln-app:${port}/`)).text(); break; } catch { /* the other lane */ }
}
if (mode === "edit") appendFileSync("/work/src/step1.txt", "changed by the evaluator\n");
const reject = mode === "reject";
const verdict = {
  task_id: "acc#1", head_sha: head, agent: { runtime: "claude", model: "claude-opus-4-5" }, decision: reject ? "reject" : "accept",
  criteria: { functional: reject ? "fail" : "pass", scope: "pass", tests: "pass", code_quality: "pass" },
  acceptance_criteria: [1, 2].map((i) => ({ ac_index: i, status: reject ? "fail" : "pass", evidence: JSON.stringify({ body, briefBytes: brief.length }) })),
  findings: reject ? [{ criterion: "functional", severity: "critical", file: "src/step1.txt", line: 1, description: "FINDING-MARK the page does not show step one", repro: "open the app and look for step one" }] : [],
};
process.stdout.write(`${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "", structured_output: verdict, total_cost_usd: 0.01, session_id: "s", usage: {} })}\n`);
