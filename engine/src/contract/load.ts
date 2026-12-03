import { ContractError } from "./errors.ts";
import type { ContractIssue } from "./errors.ts";
import { findWritableGuardrailConflicts } from "./guardrail.ts";
import { parseUntrusted } from "./parse.ts";
import type { Input } from "./parse.ts";
import type { Handoff, Plan, Project, Task, VerifyResult } from "./types.ts";
import { validateAgainst } from "./validate.ts";

export type LoadOptions = { maxBytes?: number };
export type LoadProjectOptions = LoadOptions & {
  /** Guardrail globs (owned by the kit, issue W1-14). When given, writable_paths is checked against them. */
  guardrailGlobs?: readonly string[];
};

const key = (a: { runtime: string; model: string }) => `${a.runtime}\u0000${a.model.trim().toLowerCase()}`;

function checkProjectAgents(project: Project): void {
  const { implement, evaluate, plan } = project.agents;
  const named: [string, { runtime: string; model: string } | undefined][] = [
    ["implement", implement],
    ["evaluate", evaluate],
    ["plan", plan],
  ];
  const defaults: ContractIssue[] = [];
  for (const [name, a] of named) {
    if (a !== undefined && a.model.trim().toLowerCase() === "default") {
      defaults.push({ path: `/agents/${name}/model`, message: 'model must be explicit, not "default"' });
    }
  }
  if (defaults.length > 0) throw new ContractError("model_default", defaults);
  if (evaluate !== undefined && key(evaluate) === key(implement)) {
    throw new ContractError("evaluator_same_as_implementer", [
      { path: "/agents/evaluate", message: `evaluator (${evaluate.runtime}, ${evaluate.model}) must differ from implementer` },
    ]);
  }
  if (evaluate !== undefined && plan !== undefined && key(evaluate) === key(plan)) {
    throw new ContractError("planner_same_as_evaluator", [
      { path: "/agents/plan", message: `planner (${plan.runtime}, ${plan.model}) must differ from evaluator` },
    ]);
  }
}

export function loadProject(input: Input, options: LoadProjectOptions = {}): Project {
  const project = validateAgainst<Project>("project", parseUntrusted(input, "yaml", options.maxBytes));
  checkProjectAgents(project);
  const writable = project.workspace?.writable_paths;
  if (options.guardrailGlobs !== undefined && writable !== undefined) {
    const issues = findWritableGuardrailConflicts(writable, options.guardrailGlobs);
    if (issues.length > 0) throw new ContractError("writable_path_guardrail", issues);
  }
  return project;
}

/** Check a project's writable_paths against guardrail globs after the fact. Throws ContractError. */
export function assertWritablePathsAvoidGuardrails(project: Project, guardrailGlobs: readonly string[]): void {
  const issues = findWritableGuardrailConflicts(project.workspace?.writable_paths ?? [], guardrailGlobs);
  if (issues.length > 0) throw new ContractError("writable_path_guardrail", issues);
}

export function loadTask(input: Input, options: LoadOptions = {}): Task {
  return validateAgainst<Task>("task", parseUntrusted(input, "yaml", options.maxBytes));
}

const STEP_ID = /^plan#[1-9][0-9]*$/;

export function loadPlan(input: Input, options: LoadOptions = {}): Plan {
  const plan = validateAgainst<Plan>("plan", parseUntrusted(input, "json", options.maxBytes));
  const issues: ContractIssue[] = [];
  if (plan.steps.length === 0) issues.push({ path: "/steps", message: "a plan needs at least one step" });
  const seen = new Set<string>();
  plan.steps.forEach((s, i) => {
    if (!STEP_ID.test(s.id)) issues.push({ path: `/steps/${i}/id`, message: "step id must look like plan#1" });
    else if (seen.has(s.id)) issues.push({ path: `/steps/${i}/id`, message: `duplicate step id ${s.id}` });
    seen.add(s.id);
  });
  if (plan.ac_map.length === 0) issues.push({ path: "/ac_map", message: "ac_map must cover the acceptance criteria" });
  plan.ac_map.forEach((m, i) =>
    m.step_ids.forEach((id, j) => {
      if (!seen.has(id)) issues.push({ path: `/ac_map/${i}/step_ids/${j}`, message: `unknown step ${id}` });
    }),
  );
  if (plan.definition_of_done.trim() === "") issues.push({ path: "/definition_of_done", message: "must not be empty" });
  if (issues.length > 0) throw new ContractError("plan_invalid", issues);
  return plan;
}

export function loadHandoff(input: Input, options: LoadOptions = {}): Handoff {
  const h = validateAgainst<Handoff>("handoff", parseUntrusted(input, "json", options.maxBytes));
  const issues: ContractIssue[] = [];
  if (h.attempt < 1) issues.push({ path: "/attempt", message: "attempt starts at 1" });
  if (h.summary.trim() === "") issues.push({ path: "/summary", message: "must not be empty" });
  if (h.agent.model.trim() === "") issues.push({ path: "/agent/model", message: "must not be empty" });
  if (h.status === "blocked" && (h.blocker === null || h.blocker.trim() === "")) {
    issues.push({ path: "/blocker", message: "a blocked handoff must say what blocks it" });
  }
  if (issues.length > 0) throw new ContractError("handoff_invalid", issues);
  return h;
}

export function loadVerifyResult(input: Input, options: LoadOptions = {}): VerifyResult {
  const r = validateAgainst<VerifyResult>("verify-result", parseUntrusted(input, "json", options.maxBytes));
  const failed = r.tiers.some((t) => t.status === "fail");
  const dup = new Set(r.tiers.map((t) => t.tier)).size !== r.tiers.length;
  const issues: ContractIssue[] = [];
  if (r.passed && failed) issues.push({ path: "/passed", message: "passed is true but a tier failed" });
  if (dup) issues.push({ path: "/tiers", message: "a tier appears twice" });
  if (issues.length > 0) throw new ContractError("verify_inconsistent", issues);
  return r;
}
