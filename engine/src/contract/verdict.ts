import { ContractError } from "./errors.ts";
import type { ContractIssue } from "./errors.ts";
import { parseUntrusted } from "./parse.ts";
import type { Input } from "./parse.ts";
import { TASK_ID_PATTERN, hasControl, repoPathProblem } from "./text.ts";
import type { Task, Verdict } from "./types.ts";
import { validateAgainst } from "./validate.ts";

/** Evaluator stdout is untrusted: a verdict is a few KB, so the limit is far below the 256 KiB default. */
export const MAX_VERDICT_BYTES = 128 * 1024;
export const MAX_FINDINGS = 50;
export const MAX_VERDICT_CRITERIA = 100;
/** Longest value, in UTF-16 code units, of each free text field. */
export const VERDICT_FIELD_LIMITS = Object.freeze({ evidence: 2000, description: 2000, repro: 4000, file: 500, model: 200, sha: 64 });

const SHA = /^[0-9a-f]{40,64}$/;

export type LoadVerdictOptions = {
  maxBytes?: number;
  /** The task that was evaluated: its id and its acceptance criteria are what the verdict is checked against. */
  task: Task;
  /** The SHA the evaluator was given. Required: the verdict must name exactly the commit that was graded (#26 compares it). */
  expectedHeadSha: string;
};

/**
 * Validate the evaluator's stdout. Throws ContractError: the parse and schema codes for malformed input,
 * `schema_invalid` for a size limit, `verdict_inconsistent` when the parts of the verdict contradict each other.
 * The caller treats any error as "no verdict": a malformed verdict is never read as accept or reject.
 */
export function loadVerdict(input: Input, options: LoadVerdictOptions): Verdict {
  if (typeof options !== "object" || options === null || typeof options.task !== "object" || options.task === null || typeof options.expectedHeadSha !== "string") {
    throw new ContractError("verdict_inconsistent", [{ path: "/task", message: "loadVerdict needs the task and the head SHA the verdict is for" }]);
  }
  const verdict = validateAgainst<Verdict>("verdict", parseUntrusted(input, "json", options.maxBytes ?? MAX_VERDICT_BYTES));
  const limits = limitIssues(verdict);
  if (limits.length > 0) throw new ContractError("schema_invalid", limits);
  const issues = consistencyIssues(verdict, options.task, options.expectedHeadSha);
  if (issues.length > 0) throw new ContractError("verdict_inconsistent", issues);
  return verdict;
}

function limitIssues(v: Verdict): ContractIssue[] {
  const out: ContractIssue[] = [];
  const L = VERDICT_FIELD_LIMITS;
  const over = (path: string, s: string, max: number, oneLine = false): void => {
    if (s.length > max) out.push({ path, message: `is ${s.length} characters, limit is ${max}` });
    else if (hasControl(s, !oneLine)) out.push({ path, message: "must not contain control characters" });
  };
  if (v.acceptance_criteria.length > MAX_VERDICT_CRITERIA) out.push({ path: "/acceptance_criteria", message: `more than ${MAX_VERDICT_CRITERIA} entries` });
  if (v.findings.length > MAX_FINDINGS) out.push({ path: "/findings", message: `more than ${MAX_FINDINGS} entries` });
  over("/task_id", v.task_id, 200, true);
  over("/head_sha", v.head_sha, L.sha, true);
  over("/agent/model", v.agent.model, L.model, true);
  v.acceptance_criteria.slice(0, MAX_VERDICT_CRITERIA).forEach((c, i) => over(`/acceptance_criteria/${i}/evidence`, c.evidence, L.evidence));
  v.findings.slice(0, MAX_FINDINGS).forEach((f, i) => {
    over(`/findings/${i}/description`, f.description, L.description);
    over(`/findings/${i}/repro`, f.repro, L.repro);
    if (f.file !== null) over(`/findings/${i}/file`, f.file, L.file, true);
  });
  return out;
}

function consistencyIssues(v: Verdict, task: Task, expectedHeadSha: string): ContractIssue[] {
  const out: ContractIssue[] = [];
  const bad = (path: string, message: string): void => void out.push({ path, message });

  if (!TASK_ID_PATTERN.test(v.task_id)) bad("/task_id", "must look like <project>#<key>");
  if (v.task_id !== task.task_id) bad("/task_id", "does not match the task that was evaluated");
  if (!SHA.test(v.head_sha)) bad("/head_sha", "must be a full lowercase hex SHA");
  if (v.head_sha !== expectedHeadSha) bad("/head_sha", "is not the commit the evaluator was given");
  if (v.agent.model.trim() === "") bad("/agent/model", "must not be empty");

  const failedAcs = acIssues(v, task, bad);
  const failedCriteria = Object.entries(v.criteria).filter(([, s]) => s === "fail").map(([k]) => k);
  if (v.criteria.functional === "pass" && failedAcs) bad("/criteria/functional", "is pass but an acceptance criterion failed");
  if (v.criteria.functional === "fail" && !failedAcs && !v.findings.some((f) => f.criterion === "functional")) {
    bad("/criteria/functional", "is fail but no acceptance criterion failed and no functional finding says why");
  }
  findingIssues(v, bad);

  const blocking = v.findings.some((f) => f.severity !== "minor");
  // The skill forces a reject for any relaxation finding, whatever its severity, so the loader enforces it too.
  const relaxation = v.findings.some((f) => f.criterion === "relaxation");
  if (v.decision === "accept") {
    if (relaxation) bad("/decision", "is accept but a relaxation finding is open: any relaxation forces a reject");
    if (failedCriteria.length > 0) bad("/decision", `is accept but ${failedCriteria.join(", ")} failed`);
    if (failedAcs) bad("/decision", "is accept but an acceptance criterion failed");
    if (blocking) bad("/decision", "is accept but a critical or major finding is open");
  } else {
    if (failedCriteria.length === 0 && !failedAcs) bad("/decision", "is reject but every criterion passed: minor findings alone never reject");
    // Spec 6.3: failing any criterion is a reject, whatever the severity of the findings. The implementer must get
    // something to act on: a failed AC (its evidence says what was seen) or a finding.
    if (!failedAcs && v.findings.length === 0) bad("/findings", "a reject needs a failed acceptance criterion or at least one finding, so the implementer knows what to fix");
  }
  return out;
}

/** The acceptance_criteria list must cover AC 1..n of the task exactly once. Returns whether any entry failed. */
function acIssues(v: Verdict, task: Task, bad: (path: string, message: string) => void): boolean {
  const want = task.acceptance_criteria.length;
  const seen = new Set<number>();
  let failed = false;
  v.acceptance_criteria.forEach((c, i) => {
    if (c.status === "fail") failed = true;
    if (!Number.isSafeInteger(c.ac_index) || c.ac_index < 1 || c.ac_index > want) bad(`/acceptance_criteria/${i}/ac_index`, `must be an integer from 1 to ${want}`);
    else if (seen.has(c.ac_index)) bad(`/acceptance_criteria/${i}/ac_index`, "duplicate acceptance criterion");
    seen.add(c.ac_index);
    if (c.evidence.trim() === "") bad(`/acceptance_criteria/${i}/evidence`, "must not be empty: say what was observed");
  });
  for (let n = 1; n <= want; n++) if (!seen.has(n)) bad("/acceptance_criteria", `AC ${n} of the task has no entry`);
  return failed;
}

function findingIssues(v: Verdict, bad: (path: string, message: string) => void): void {
  v.findings.forEach((f, i) => {
    const at = `/findings/${i}`;
    if (f.description.trim() === "") bad(`${at}/description`, "must not be empty");
    if (f.repro.trim() === "" && f.severity !== "minor") bad(`${at}/repro`, "a critical or major finding needs steps to reproduce it");
    if (f.file !== null) {
      const p = repoPathProblem(f.file, { allowGlobChars: false });
      if (p !== undefined) bad(`${at}/file`, p);
    }
    if (f.line !== null && (!Number.isSafeInteger(f.line) || f.line < 1 || f.line > 10_000_000)) bad(`${at}/line`, "must be an integer from 1 to 10000000");
    if (f.line !== null && f.file === null) bad(`${at}/line`, "a line needs a file");
    const own = f.criterion === "relaxation" ? undefined : v.criteria[f.criterion];
    if (own === "pass" && f.severity !== "minor") bad(`${at}/criterion`, `${f.criterion} is marked pass but has a ${f.severity} finding`);
  });
}
