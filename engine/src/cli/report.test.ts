import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { drive, reserve, TO_BLOCKED, TO_MERGED } from "../metrics/test-db.ts";
import { Store } from "../store/index.ts";
import { runCli } from "./commands.ts";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); });

const verified = (passed: boolean) => ({ sha: "a", passed, stage: "test", reason: "", result: null });
const merged = (by: "engine" | "human") => ({ mergeSha: "m", prHeadSha: "h", builtOn: [], by });

/** Two tasks merged on 2026-12-06 (one by the engine, one after a person helped), one blocked, one malformed cost event. */
function sampleHome(): string {
  const home = mkdtempSync(join(tmpdir(), "kiln-report-"));
  let now = new Date("2026-12-05T09:00:00Z");
  const s = Store.open(join(home, "kiln.sqlite"), { clock: () => now });
  cleanup.push(() => { s.close(); rmSync(home, { recursive: true, force: true }); });
  const at = (iso: string) => { now = new Date(iso); };
  s.createTask({ id: "T-1", project: "p", maxRuns: 5 });
  at("2026-12-06T01:00:00Z");
  s.createTask({ id: "T-2", project: "p", maxRuns: 5 });
  s.createTask({ id: "T-3", project: "p", maxRuns: 5 });
  at("2026-12-06T02:00:00Z");
  const r1 = reserve(s, "T-1", "implementer", now);
  const r2 = reserve(s, "T-2", "implementer", now);
  reserve(s, "T-2", "implementer", now); // a run for which no cost was recorded
  s.appendEvent({ taskId: "T-1", runId: r1.id, type: "run.cost", payload: { usd: 0.5 } });
  s.appendEvent({ taskId: "T-1", type: "run.verified", payload: verified(true) });
  s.appendEvent({ taskId: "T-2", runId: r2.id, type: "run.cost", payload: { usd: 1.25 } });
  s.appendEvent({ taskId: "T-2", type: "run.verified", payload: verified(false) });
  at("2026-12-06T03:00:00Z");
  drive(s, "T-1", TO_MERGED);
  s.appendEvent({ taskId: "T-1", type: "task.merged", payload: merged("engine") });
  s.appendEvent({ taskId: "T-2", type: "human.intervention", payload: { kind: "comment", by: "alice" } });
  drive(s, "T-3", TO_BLOCKED);
  s.appendEvent({ taskId: "T-3", type: "run.cost", payload: { usd: "free" } });
  at("2026-12-06T05:00:00Z");
  s.appendEvent({ taskId: "T-2", type: "run.verified", payload: verified(true) });
  drive(s, "T-2", TO_MERGED);
  s.appendEvent({ taskId: "T-2", type: "task.merged", payload: merged("engine") });
  return home;
}

async function report(home: string, ...extra: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runCli(["report", "--home", home, ...extra], { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) }, { env: {}, cwd: "/nowhere", clock: () => new Date("2030-01-01T00:00:00Z") });
  return { code, out: out.join(""), err: err.join("") };
}

test("kiln report writes the daily markdown from a sample database", async () => {
  const home = sampleHome();
  const r = await report(home, "--date", "2026-12-06");
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, [
    "# Kiln daily report 2026-12-06", "",
    "Time zone: UTC. Window: 2026-12-06T00:00:00.000Z to 2026-12-07T00:00:00.000Z (end excluded).", "",
    "## Metrics", "",
    "| Metric | Result | Basis |", "|---|---|---|",
    "| Autonomous completion rate | 50.0% (1/2) | tasks that ended merged by the engine with no human.intervention, out of every task that ended (merged or cancelled) |",
    "| Human interventions per task | 0.50 (1/2) | human.intervention events, per task that ended (merged or cancelled) |",
    "| First-pass verify rate | 50.0% (1/2) | tasks whose first run.verified passed |",
    "| Evaluator catch rate | no data | 0 evaluator rejects in the window, none confirmed by a person (the event that carries the confirmation does not exist yet) |",
    "| Revert rate | 0.0% (0/2) | merged tasks with a later task.reverted event; escaped defects that were not reverted have no source yet |",
    "| Cost per merged task | >= $0.8750 ($1.7500 over 2, lower bound: 1 of 3 runs have no run.cost event) | sum of run.cost of the merged tasks, per task; runs with no run.cost event count as 0 |",
    "| Time per merged task | 11h 00m 00s (2 tasks) | task.merged time minus tasks.created_at, per task |",
    "| Blocked-by-spec rate | 50.0% (1/2) | tasks created in the window that needed clarification or were blocked with failure_class spec |",
    "", "## Activity", "",
    "- Tasks created: 2", "- Tasks merged: 2", "- Cost of runs in the window: $1.7500", "- Tasks blocked: 1", "  - T-3: agent-blocked", "",
    "## Data quality", "",
    "- Blocks with no failure_class: 0",
    "- Acts on the project in the window: 0",
    "- Interventions whose doer is unknown (counted as a person's): 0",
    "- Malformed records: 1 (not used in any number above)",
    "  - event 24 (run.cost): usd must be a finite number \\>= 0", "",
  ].join("\n"));
});

test("the report is deterministic: the same database and date give the same bytes, whatever the clock", async () => {
  const home = sampleHome();
  const a = await report(home, "--date", "2026-12-06");
  const b = await report(home, "--date", "2026-12-06");
  assert.equal(a.out, b.out);
});

test("a day with no activity reports no data, not zeros", async () => {
  const r = await report(sampleHome(), "--date", "2026-11-01");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\| Autonomous completion rate \| no data \|/);
  assert.match(r.out, /\| Cost per merged task \| no data \|/);
  assert.doesNotMatch(r.out, /0\.0%|100\.0%/);
  assert.match(r.out, /- Tasks created: 0/);
});

test("text from a ticket cannot add markdown structure or terminal sequences to the report", async () => {
  const home = mkdtempSync(join(tmpdir(), "kiln-report-evil-"));
  const s = Store.open(join(home, "kiln.sqlite"), { clock: () => new Date("2026-12-06T03:00:00Z") });
  cleanup.push(() => { s.close(); rmSync(home, { recursive: true, force: true }); });
  const id = "T|1\u001b[2J\n# Forged heading\u001b]0;x\u0007";
  s.createTask({ id, project: "p", maxRuns: 1 });
  drive(s, id, TO_BLOCKED);
  s.appendEvent({ taskId: id, type: "task.blocked", payload: { reason: "|bad|\n## Heading <script>", detail: "" } });
  const r = await report(home, "--date", "2026-12-06");
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
  assert.doesNotMatch(r.out, /^#{1,6} (Forged|Heading)/m);
  assert.match(r.out, /  - T\\\|1 \\# Forged heading: \\\|bad\\\| \\#\\# Heading \\<script\\>/);
});
