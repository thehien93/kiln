import type { Plan, Task, Verdict, VerifyResult } from "../contract/index.ts";
import { openDossier, readPlan, readTask } from "../dossier/index.ts";
import { PrError } from "./errors.ts";
import { assertNoSecrets, codeBlock, codeSpan, cutBytes, defang } from "./text.ts";

/** GitHub allows 65536 characters; bytes are at least characters, so this holds for multibyte text too (L132). */
export const MAX_PR_BODY_BYTES = 60_000;
export const MAX_PR_TITLE_CHARS = 200;
export const MAX_LIST_ITEMS = 30;
export const MAX_ITEM_BYTES = 200;
export const MAX_FINDINGS_SHOWN = 20;
export const MAX_DONE_BYTES = 4000;

export type PrBodyInput = {
  task: Task;
  plan: Plan;
  verify: VerifyResult;
  verdict: Verdict;
  /** Values the engine holds that must never appear (env secrets). Checked in addition to the built-in rules. */
  knownSecrets?: readonly string[];
};

/**
 * One untrusted line: defanged, scanned whole BEFORE it is cut (a secret that is cut in half is no longer found,
 * L110), then cut. A backtick becomes a modifier letter so a line cannot make its own fence long and eat the size budget.
 */
function line(text: string, known: readonly string[]): string {
  const clean = defang(text);
  assertNoSecrets(clean, known);
  return codeSpan(cutBytes(clean.replace(/\s+/g, " ").replaceAll("`", "\u02CB"), MAX_ITEM_BYTES));
}

function more(total: number, shown: number): string[] {
  return total > shown ? [`- ... and ${total - shown} more (not shown)`] : [];
}

function section(title: string, lines: readonly string[]): string[] {
  return [`## ${title}`, "", ...lines, ""];
}

/** The title of the PR: one line, untrusted text defanged and cut by characters. */
export function buildPrTitle(task: Task, known: readonly string[] = []): string {
  const clean = defang(task.title).replace(/\s+/g, " ").trim();
  assertNoSecrets(clean, known);
  return `[kiln] ${Array.from(clean).slice(0, MAX_PR_TITLE_CHARS).join("")}`;
}

/**
 * The PR body from the frozen contract, the verify result and the verdict (spec 5.1). Same input, same text: no
 * clock, no ids. Everything from the ticket or an agent is shown in a code span or a fenced block and defanged
 * as well; only the engine's own words, counts and the head SHA stand outside. Throws SECRET_IN_BODY, never redacts.
 */
export function buildPrBody(input: PrBodyInput): string {
  const { task, plan, verify, verdict } = input;
  const known = input.knownSecrets ?? [];
  if (!/^[0-9a-f]{40}$/.test(verdict.head_sha)) throw new PrError("BAD_ARGUMENT", "verdict head_sha is not a full SHA");
  const doneText = defang(plan.definition_of_done);
  assertNoSecrets(doneText, known);

  const steps = plan.steps.slice(0, MAX_LIST_ITEMS).map((s) => `- ${line(s.id, known)}: ${line(s.title, known)}`);
  const criteria = task.acceptance_criteria.slice(0, MAX_LIST_ITEMS).map((c, i) => `${i + 1}. ${line(c, known)}`);
  const tiers = verify.tiers.slice(0, MAX_LIST_ITEMS).map((t) => `- ${t.tier}: ${t.status}${t.summary === undefined ? "" : ` ${line(t.summary, known)}`}`);
  const acs = verdict.acceptance_criteria.slice(0, MAX_LIST_ITEMS).map((a) => `- AC ${a.ac_index}: ${a.status} ${line(a.evidence, known)}`);
  const findings = verdict.findings.slice(0, MAX_FINDINGS_SHOWN).map((f) => {
    const where = f.file === null ? "" : ` ${line(f.line === null ? f.file : `${f.file}:${f.line}`, known)}`;
    return `- ${f.severity} ${f.criterion}${where} ${line(f.description, known)}`;
  });

  const parts = [
    `Draft pull request opened by Kiln for task ${line(task.task_id, known)}.`,
    "",
    "Text quoted from the ticket and from agents is shown as code and is not trusted.",
    "",
    ...section("Task", [`Title: ${line(task.title, known)}`, ...(task.source?.url === undefined ? [] : [`Ticket: ${line(task.source.url, known)}`])]),
    ...section("Contract", [
      "Definition of done:",
      "",
      codeBlock(cutBytes(doneText, MAX_DONE_BYTES)),
      "",
      `Steps (${plan.steps.length}):`,
      ...steps,
      ...more(plan.steps.length, steps.length),
      "",
      `Acceptance criteria (${task.acceptance_criteria.length}):`,
      ...criteria,
      ...more(task.acceptance_criteria.length, criteria.length),
    ]),
    ...section("Evidence", [`Verify: ${verify.passed ? "passed" : "failed"}`, ...tiers, ...more(verify.tiers.length, tiers.length)]),
    ...section("Verdict", [
      `Decision: ${verdict.decision}`,
      `Head: ${verdict.head_sha}`,
      `Findings: ${verdict.findings.length}`,
      ...acs,
      ...more(verdict.acceptance_criteria.length, acs.length),
      ...findings,
      ...more(verdict.findings.length, findings.length),
    ]),
  ];
  // Defensive: every list and item is capped above, and "worst case" in body.test.ts shows the sum stays well under this.
  const body = cutBytes(parts.join("\n").trimEnd(), MAX_PR_BODY_BYTES);
  assertNoSecrets(body, known);
  return body;
}

/** Reads the task and the frozen plan from the dossier, so the body never takes them from the caller's memory. */
export function buildPrFromDossier(
  d: { home: string; projectId: string; taskId: string },
  rest: { verify: VerifyResult; verdict: Verdict; knownSecrets?: readonly string[] },
): { title: string; body: string } {
  const dossier = openDossier(d.home, d.projectId, d.taskId);
  const task = readTask(dossier);
  const plan = readPlan(dossier);
  if (plan === undefined) throw new PrError("BAD_ARGUMENT", "the contract is not frozen yet");
  const known = rest.knownSecrets ?? [];
  return { title: buildPrTitle(task, known), body: buildPrBody({ task, plan, ...rest }) };
}
