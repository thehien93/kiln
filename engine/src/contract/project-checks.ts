import { ContractError } from "./errors.ts";
import type { ContractIssue } from "./errors.ts";
import { findWritableGuardrailConflicts } from "./guardrail.ts";
import { isTimeZone, limitsProblem, resolveLimits } from "./limits.ts";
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

// Real credential shapes: case-sensitive prefix plus a token-like length. Ordinary variable names
// such as NPM_TOKEN, GITHUB_PAT_KILN, SK_API_KEY or GLPAT_TOKEN must pass.
const TOKEN_LIKE = [
  /^gh[pousr]_[A-Za-z0-9]{36,}$/,
  /^ghs_[A-Za-z0-9_]{36,}$/, // the start of a GitHub App token of October 2026, `ghs_<app id>_<JWT>`
  /^github_pat_[A-Za-z0-9_]{22,}$/,
  /^sk[-_][A-Za-z0-9_-]{20,}$/,
  /^sk_(?:live|test)_[A-Za-z0-9]{16,}$/,
  /^xox[abprs][A-Za-z0-9-]{20,}$/,
  /^glpat[-_][A-Za-z0-9_-]{20,}$/,
  /^(?:AKIA|ASIA)[A-Z0-9]{16}$/,
  /^AIza[A-Za-z0-9_-]{35}$/,
  /^npm_[A-Za-z0-9]{36}$/,
  /^pypi-[A-Za-z0-9_-]{20,}$/,
];

function checkSecretRef(project: Project): void {
  const ref = project.tracker?.secret_ref;
  if (ref === undefined) return;
  const name = ref.slice("env:".length);
  // The value is never echoed: it may be the secret itself.
  if (TOKEN_LIKE.some((re) => re.test(name))) {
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
  const zone = project.limits?.budget_time_zone;
  if (zone !== undefined && !isTimeZone(zone)) {
    throw new ContractError("limits_invalid", [{ path: "/limits/budget_time_zone", message: "must be an IANA time zone name such as UTC or Asia/Ho_Chi_Minh" }]);
  }
}

/** The services the engine can start for a slot (`workspace.services`). Only postgres: an unknown name is refused before any paid call. */
export const KNOWN_SERVICES: readonly string[] = ["postgres"];

function checkServices(project: Project): void {
  const issues: ContractIssue[] = [];
  (project.workspace?.services ?? []).forEach((name, index) => {
    if (!KNOWN_SERVICES.includes(name)) issues.push({ path: `/workspace/services/${index}`, message: `unknown service ${JSON.stringify(name.slice(0, 40))}: the engine starts only ${KNOWN_SERVICES.join(", ")}` });
  });
  if (issues.length > 0) throw new ContractError("unknown_service", issues);
}

export function checkProject(project: Project, guardrailGlobs: readonly string[] | undefined): void {
  checkAgents(project);
  checkSecretRef(project);
  checkPaths(project);
  checkServices(project);
  checkLimits(project);
  if (guardrailGlobs !== undefined) {
    const issues = findWritableGuardrailConflicts(project.workspace?.writable_paths ?? [], guardrailGlobs);
    if (issues.length > 0) throw new ContractError("writable_path_guardrail", issues);
  }
}
