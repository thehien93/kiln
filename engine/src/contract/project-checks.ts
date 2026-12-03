import { ContractError } from "./errors.ts";
import type { ContractIssue } from "./errors.ts";
import { findWritableGuardrailConflicts } from "./guardrail.ts";
import { limitsProblem, resolveLimits } from "./limits.ts";
import { pathIssues, repoPathProblem } from "./text.ts";
import type { Project } from "./types.ts";

const key = (a: { runtime: string; model: string }) => `${a.runtime}\u0000${a.model.trim().toLowerCase()}`;

function checkAgents(project: Project): void {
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

// Env variable names that are really credentials pasted into the wrong field.
const TOKEN_LIKE = /^(ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|sk-|sk_|xox[abprs]|glpat|AKIA|ASIA|AIza|npm_|pypi-)/i;

function checkSecretRef(project: Project): void {
  const ref = project.tracker?.secret_ref;
  if (ref === undefined) return;
  const name = ref.slice("env:".length);
  // The value is never echoed: it may be the secret itself.
  if (TOKEN_LIKE.test(name) || name.length > 64) {
    throw new ContractError("secret_ref_invalid", [
      { path: "/tracker/secret_ref", message: "must be env:<NAME OF AN ENVIRONMENT VARIABLE>, this looks like a secret value" },
    ]);
  }
}

function checkPaths(project: Project): void {
  const issues: ContractIssue[] = [
    ...pathIssues(project.workspace?.writable_paths ?? [], "/workspace/writable_paths", { allowGlobChars: false }),
    ...pathIssues(project.workspace?.dependency_paths ?? [], "/workspace/dependency_paths", { allowGlobChars: false }),
  ];
  const index = project.knowledge?.index;
  if (index !== undefined) {
    const message = repoPathProblem(index, { allowGlobChars: true });
    if (message !== undefined) issues.push({ path: "/knowledge/index", message });
  }
  if (issues.length > 0) throw new ContractError("invalid_path", issues);
}

function checkLimits(project: Project): void {
  const problem = limitsProblem(resolveLimits(project));
  if (problem !== undefined) throw new ContractError("limits_invalid", [{ path: "/limits/max_runs", message: problem }]);
}

export function checkProject(project: Project, guardrailGlobs: readonly string[] | undefined): void {
  checkAgents(project);
  checkSecretRef(project);
  checkPaths(project);
  checkLimits(project);
  if (guardrailGlobs !== undefined) {
    const issues = findWritableGuardrailConflicts(project.workspace?.writable_paths ?? [], guardrailGlobs);
    if (issues.length > 0) throw new ContractError("writable_path_guardrail", issues);
  }
}
