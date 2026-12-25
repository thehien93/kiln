import { ContractError } from "../contract/errors.ts";
import { loadProject } from "../contract/load.ts";
import type { Project } from "../contract/types.ts";
import type { TreeSource } from "../guardrails/tree-source.ts";
import { makeTokenRedactor } from "../publish/auth-env.ts";
import { evaluatorProblems } from "../run/evaluator-config.ts";
import { checkAppLogin } from "./app-login.ts";
import type { AppIdentity } from "./app-login.ts";
import { checkCiSecrets } from "./ci-secrets.ts";
import type { GithubClient } from "./github.ts";
import { checkRequiredChecks } from "./required-checks.ts";
import { checkGuardrailImports } from "./guardrail-check.ts";
import type { LocalRepo } from "./sources.ts";
import { githubWorkflowSource } from "./sources.ts";
import { checkProtection, checkToken } from "./token-checks.ts";
import type { Finding, Report } from "./types.ts";
import { loadWorkflows } from "./workflows.ts";

export type DoctorInput = {
  /** The text of `.kiln/project.yaml`. */
  projectYaml: string;
  guardrailGlobs: readonly string[];
  /** Required keys (L118): the doctor masks this token in everything it reports. `undefined` is a stated absence. */
  token: string | undefined;
  client: GithubClient | undefined;
  /** Used when GitHub cannot be asked (no token) or the base head cannot be read. */
  localWorkflows: TreeSource | undefined;
  /** The checkout read when GitHub cannot be asked: its base commit, or its files for `install`. Required key: a doctor without a source is an error finding, never a skipped check. */
  localRepo: ((base: string) => Promise<LocalRepo>) | undefined;
  /** `install` only: it just wrote the lines the check asks for, so those findings are warnings until they are committed. */
  guardrailLinesWritten?: boolean;
  /** `doctor`: no token is an error. `install`: it is a warning, because the token may not exist yet. */
  requireToken: boolean;
  /** Names and values the engine may read: only the model key of the evaluator is looked at (present or not, never shown). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Given when the person is setting up `kiln start` (the App is in the environment): the login the engine will use as its own is checked too. */
  app?: AppIdentity;
};

const REMOTE_RE = /^github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?$/;
const BRANCH_RE = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;

function issue(level: Finding["level"], code: Finding["code"], message: string): Finding {
  return { level, code, message };
}

function placeholders(p: Project): boolean {
  const texts = [p.id, p.repo.path, p.repo.remote ?? "", ...Object.values(p.agents).map((a) => a.model)];
  return p.id === "replace-me" || texts.some((t) => t.includes("REPLACE"));
}

function loadContract(input: DoctorInput): { project?: Project; findings: Finding[] } {
  try {
    const project = loadProject(input.projectYaml, { guardrailGlobs: input.guardrailGlobs });
    const findings = placeholders(project) ? [issue("error", "placeholder_left", "project.yaml still has a REPLACE placeholder (id, repo or model)")] : [];
    return { project, findings };
  } catch (e) {
    if (!(e instanceof ContractError)) throw e;
    return { findings: [issue("error", "contract_invalid", `project.yaml: ${e.message}`)] };
  }
}

function repoOf(p: Project): { repo: string; base: string } | Finding {
  const m = REMOTE_RE.exec(p.repo.remote ?? "");
  if (m === null) return issue("error", "remote_invalid", "repo.remote must be github.com/<owner>/<name>");
  if (!BRANCH_RE.test(p.repo.base_branch) || p.repo.base_branch.includes("..") || p.repo.base_branch.endsWith("/")) {
    return issue("error", "remote_invalid", "repo.base_branch is not a usable branch name");
  }
  return { repo: `${m[1]}/${m[2]}`, base: p.repo.base_branch };
}

async function checkWorkflows(source: TreeSource, required: readonly string[]): Promise<Finding[]> {
  const { workflows, findings } = await loadWorkflows(source);
  return [...findings, ...checkRequiredChecks(required, workflows), ...checkCiSecrets(workflows)];
}

/** The generic shapes of GitHub tokens, for a token that is not the one given (for example one echoed in a body). */
const TOKEN_SHAPES = /\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{8,}/g;

function tidy(f: Finding, mask: (s: string) => string): Finding {
  // One line, no control characters (L67), masked, bounded.
  const line = mask(f.message).replace(TOKEN_SHAPES, "***").replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, "?");
  return { ...f, message: line.length > 400 ? `${line.slice(0, 397)}...` : line };
}

/**
 * The checks of spec 2, 4.6, 7.2 and 7.3, in the order contract, token, required checks, secrets in CI. Returns every
 * finding (never stops at the first). `ok` is true when none has level `error`.
 */
export async function runDoctor(input: DoctorInput): Promise<Report> {
  const mask = input.token === undefined || input.token === "" ? (s: string) => s : makeTokenRedactor(input.token);
  const { project, findings } = loadContract(input);
  if (project === undefined) return finish(findings, mask);
  // A model that is still a placeholder cannot be compared: the placeholder finding already says what to do.
  for (const p of findings.length > 0 ? [] : evaluatorProblems(project, input.env ?? {})) {
    findings.push(issue(p.code === "evaluator_key_missing" && !input.requireToken ? "warn" : "error", p.code, p.message));
  }
  const target = repoOf(project);
  if ("code" in target) return finish([...findings, target], mask);
  const required = project.workspace?.required_checks ?? [];
  if (required.length === 0) findings.push(issue("warn", "required_checks_empty", "workspace.required_checks is empty: the merge queue waits for no check"));

  let sha: string | undefined;
  if (input.client === undefined || input.token === undefined || input.token === "") {
    findings.push(issue(input.requireToken ? "error" : "warn", "token_missing", "no token was given, so the token checks were not run"));
  } else {
    const t = await checkToken(input.client, input.token, target.repo, target.base);
    findings.push(...t.findings);
    sha = t.baseSha;
    // Only a token that got this far is used again: a malformed or rejected one is not sent anywhere else.
    if (sha !== undefined) findings.push(...(await checkProtection(input.client, target.repo, target.base, required)));
  }
  if (input.app !== undefined) findings.push(...(await checkAppLogin(sha !== undefined ? input.client : undefined, input.app)));
  const source = input.client !== undefined && sha !== undefined ? githubWorkflowSource(input.client, target.repo, sha) : input.localWorkflows;
  if (source === undefined) findings.push(issue("error", "workflows_unreadable", "no workflow source: nothing could be read"));
  else findings.push(...(await checkWorkflows(source, required)));
  findings.push(...(await checkGuardrailImports({ input, project, repo: target.repo, base: target.base, sha })));
  return finish(findings, mask);
}

function finish(findings: readonly Finding[], mask: (s: string) => string): Report {
  const tidied = findings.map((f) => tidy({ ...f, message: f.message.slice(0, 2000) }, mask));
  return { ok: !tidied.some((f) => f.level === "error"), findings: tidied };
}
