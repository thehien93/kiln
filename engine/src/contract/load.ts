import { checkHandoff, checkPlan, checkVerifyResult } from "./artifact-checks.ts";
import type { ExpectedHandoff } from "./artifact-checks.ts";
import { ContractError } from "./errors.ts";
import { findWritableGuardrailConflicts } from "./guardrail.ts";
import { parseUntrusted } from "./parse.ts";
import type { Input } from "./parse.ts";
import { checkProject } from "./project-checks.ts";
import type { Handoff, Plan, Project, Task, VerifyResult } from "./types.ts";
import { validateAgainst } from "./validate.ts";

export type LoadOptions = { maxBytes?: number };
export type LoadProjectOptions = LoadOptions & {
  /** Guardrail globs (owned by the kit, issue W1-14). When given, writable_paths is checked against them. */
  guardrailGlobs?: readonly string[];
};
export type LoadPlanOptions = LoadOptions & {
  /** The task the plan is for: its id and acceptance criteria are what the plan is checked against. */
  task: Task;
};
export type LoadHandoffOptions = LoadOptions & ExpectedHandoff;

/**
 * Always checks that writable_paths, dependency_paths and knowledge.index are relative paths inside the
 * repo (the first two literal, without glob characters), secret_ref, agents and limits. With
 * `guardrailGlobs` it also checks writable_paths against them.
 */
export function loadProject(input: Input, options: LoadProjectOptions = {}): Project {
  const project = validateAgainst<Project>("project", parseUntrusted(input, "yaml", options.maxBytes));
  checkProject(project, options.guardrailGlobs);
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

export function loadPlan(input: Input, options: LoadPlanOptions): Plan {
  const plan = validateAgainst<Plan>("plan", parseUntrusted(input, "json", options.maxBytes));
  checkPlan(plan, options.task);
  return plan;
}

export function loadHandoff(input: Input, options: LoadHandoffOptions = {}): Handoff {
  const h = validateAgainst<Handoff>("handoff", parseUntrusted(input, "json", options.maxBytes));
  checkHandoff(h, options);
  return h;
}

export function loadVerifyResult(input: Input, options: LoadOptions = {}): VerifyResult {
  const r = validateAgainst<VerifyResult>("verify-result", parseUntrusted(input, "json", options.maxBytes));
  checkVerifyResult(r);
  return r;
}
