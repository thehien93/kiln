import { ContractError } from "./errors.ts";
import type { ContractIssue } from "./errors.ts";
import { RUN_ID_PATTERN, STEP_ID_PATTERN, TASK_ID_PATTERN, controlIssues, hasControl, pathIssues, repoPathProblem } from "./text.ts";
import type { Handoff, Plan, Task, VerifyResult, VerifyTier } from "./types.ts";

export const MAX_PLAN_STEPS = 100;
export const MAX_ATTEMPT = 100;

const FREE_TEXT = /^\/(summary|decisions|dead_ends|notes|open_questions|blocker)(\/|$)/;

export type ExpectedHandoff = { expectedTaskId?: string; expectedRunId?: string };

export function checkHandoff(h: Handoff, expected: ExpectedHandoff): void {
  // task_id, run_id and completed_steps end up in commit trailers (spec 5.5): one line, strict shape.
  const issues: ContractIssue[] = controlIssues(h, "", (at) => !FREE_TEXT.test(at));
  if (!TASK_ID_PATTERN.test(h.task_id)) issues.push({ path: "/task_id", message: "must look like <project>#<key>" });
  if (!RUN_ID_PATTERN.test(h.run_id) || h.run_id.includes("..")) {
    issues.push({ path: "/run_id", message: "must be 1-64 characters of A-Z a-z 0-9 . _ - and not contain '..'" });
  }
  if (expected.expectedTaskId !== undefined && h.task_id !== expected.expectedTaskId) {
    issues.push({ path: "/task_id", message: "does not match the task this run was started for" });
  }
  if (expected.expectedRunId !== undefined && h.run_id !== expected.expectedRunId) {
    issues.push({ path: "/run_id", message: "does not match the run this handoff was requested from" });
  }
  if (!Number.isSafeInteger(h.attempt) || h.attempt < 1 || h.attempt > MAX_ATTEMPT) {
    issues.push({ path: "/attempt", message: `must be an integer from 1 to ${MAX_ATTEMPT}` });
  }
  if (h.summary.trim() === "") issues.push({ path: "/summary", message: "must not be empty" });
  if (h.agent.model.trim() === "") issues.push({ path: "/agent/model", message: "must not be empty" });
  const seen = new Set<string>();
  h.completed_steps.forEach((s, i) => {
    if (!STEP_ID_PATTERN.test(s)) issues.push({ path: `/completed_steps/${i}`, message: "must look like plan#1" });
    else if (seen.has(s)) issues.push({ path: `/completed_steps/${i}`, message: "duplicate step" });
    seen.add(s);
  });
  issues.push(
    ...pathIssues(h.files_touched, "/files_touched", { allowGlobChars: true }),
    ...pathIssues(h.context_pointers, "/context_pointers", { allowGlobChars: true }),
  );
  if (h.verify_ref !== null) {
    const m = repoPathProblem(h.verify_ref, { allowGlobChars: true });
    if (m !== undefined) issues.push({ path: "/verify_ref", message: m });
  }
  if (h.status === "blocked" && (h.blocker === null || h.blocker.trim() === "")) {
    issues.push({ path: "/blocker", message: "a blocked handoff must say what blocks it" });
  }
  if (h.status === "done" && h.blocker !== null) issues.push({ path: "/blocker", message: "a done handoff must have blocker: null" });
  if (issues.length > 0) throw new ContractError("handoff_invalid", issues);
}

export function checkPlan(plan: Plan, task: Task): void {
  const issues: ContractIssue[] = [];
  const bad = (path: string, message: string) => issues.push({ path, message });
  if (plan.task_id !== task.task_id) bad("/task_id", "does not match the task");
  const empty = (s: string, path: string, oneLine: boolean) => {
    if (s.trim() === "") bad(path, "must not be empty");
    else if (hasControl(s, !oneLine)) bad(path, "must not contain control characters");
  };
  empty(plan.definition_of_done, "/definition_of_done", false);
  if (plan.steps.length === 0) bad("/steps", "a plan needs at least one step");
  if (plan.steps.length > MAX_PLAN_STEPS) bad("/steps", `at most ${MAX_PLAN_STEPS} steps`);
  const ids = new Set<string>();
  plan.steps.forEach((s, i) => {
    const want = `plan#${i + 1}`;
    if (s.id !== want) bad(`/steps/${i}/id`, ids.has(s.id) ? `duplicate step id ${s.id}` : `step ids run plan#1, plan#2, ... without gaps: expected ${want}`);
    ids.add(s.id);
    empty(s.title, `/steps/${i}/title`, true);
    empty(s.description, `/steps/${i}/description`, false);
  });
  const covered = new Set<number>();
  plan.ac_map.forEach((m, i) => {
    if (!Number.isSafeInteger(m.ac_index) || m.ac_index < 1 || m.ac_index > task.acceptance_criteria.length) {
      bad(`/ac_map/${i}/ac_index`, `must be 1 to ${task.acceptance_criteria.length}, an index into acceptance_criteria`);
    } else if (covered.has(m.ac_index)) bad(`/ac_map/${i}/ac_index`, `criterion ${m.ac_index} is covered twice`);
    covered.add(m.ac_index);
    empty(m.verification, `/ac_map/${i}/verification`, false);
    if (m.step_ids.length === 0) bad(`/ac_map/${i}/step_ids`, "needs at least one step");
    const own = new Set<string>();
    m.step_ids.forEach((id, j) => {
      if (!ids.has(id)) bad(`/ac_map/${i}/step_ids/${j}`, `unknown step ${id}`);
      else if (own.has(id)) bad(`/ac_map/${i}/step_ids/${j}`, `duplicate step ${id}`);
      own.add(id);
    });
  });
  for (let n = 1; n <= task.acceptance_criteria.length; n++) {
    if (!covered.has(n)) bad("/ac_map", `acceptance criterion ${n} is not covered`);
  }
  if (issues.length > 0) throw new ContractError("plan_invalid", issues);
}

export function checkVerifyResult(r: VerifyResult): void {
  const issues: ContractIssue[] = [];
  const fails = r.tiers.filter((t) => t.status === "fail").length;
  const passes = r.tiers.filter((t) => t.status === "pass").length;
  if (r.passed && (fails > 0 || passes === 0)) {
    issues.push({ path: "/passed", message: fails > 0 ? "passed is true but a tier failed" : "passed is true but no tier passed" });
  }
  if (!r.passed && fails === 0) issues.push({ path: "/passed", message: "passed is false but no tier failed" });
  if (new Set(r.tiers.map((t) => t.tier)).size !== r.tiers.length) issues.push({ path: "/tiers", message: "a tier appears twice" });
  if (issues.length > 0) throw new ContractError("verify_inconsistent", issues);
}

/** True when every tier in `required` is present in the result with status "pass" (skipped is not a pass). */
export function requiredTiersPassed(result: VerifyResult, required: readonly VerifyTier[]): boolean {
  return required.every((tier) => result.tiers.some((t) => t.tier === tier && t.status === "pass"));
}
