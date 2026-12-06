import type { Handoff, Task, VerifyResult } from "../contract/index.ts";
import type { Progress } from "../dossier/index.ts";
import { keptAfter, renderBrief, totalEntries, cutItems } from "./brief-render.ts";
import type { CutItem, Kept, NoteLevel, Parts } from "./brief-render.ts";
import { ContextError } from "./errors.ts";
import { clip, sanitize } from "./fence.ts";
import { CAPS, LIMITS, condenseVerify, mergeLearned, safePointer } from "./sections.ts";
import type { NumberedHandoff } from "./sections.ts";
import { estimateTokens } from "./tokens.ts";

export type { CutItem } from "./brief-render.ts";

/** Spec 5.3: "about 8k tokens". Measured with the over-estimate of tokens.ts. */
export const DEFAULT_BUDGET_TOKENS = 8000;

export type BriefInput = {
  stage: Handoff["stage"];
  runId: string;
  attempt: number;
  /** The base SHA the skill, lessons and pointers were read at. Printed so a debug reader knows. */
  baseSha: string;
  task: Task;
  /** contract.md as stored; null before the plan stage has ended. */
  contractMd: string | null;
  progress: Progress | null;
  /** Every stored handoff of the task. Order does not matter: they are sorted by number. */
  handoffs: readonly NumberedHandoff[];
  /** The previous run's handoff failed validation (spec 5.5): tell the agent to verify everything. */
  previousHandoffInvalid?: boolean;
  lastVerify: VerifyResult | null;
  /** The stage skill, read from base (never from the agent's branch). */
  skill: { path: string; text: string };
  /** Lessons already selected and read from base. Sorted by path inside buildBrief. */
  lessons: readonly { path: string; text: string }[];
  /** `knowledge.index` of project.yaml. Every agent is told to read it: Claude with `--setting-sources user` loads no AGENTS.md. */
  knowledgeIndex: string | undefined;
  /** K, from the same value the engine checks the plan against (`DEFAULT_STEPS_PER_RUN`). Rendered in item 1. */
  stepsPerRun?: number;
  budgetTokens?: number;
};

export type BriefReport = {
  budgetTokens: number;
  estimatedTokens: number;
  /** Tokens of items 1 to 3 alone, from the same render the brief is made with. */
  requiredTokens: number;
  cut: CutItem[];
  /** How much of the cut note survived: it is shortened, then dropped, before items 1 to 3 would be touched. */
  noteLevel: NoteLevel | "none";
  /** Entries beyond the per-list caps, never considered (newest first). Not part of `cut`. */
  omitted: { learned: number; lessons: number; pointers: number };
  /** Kinds of text clipped to a field limit (not cut by budget): learned, verify, handoff, lesson. */
  truncated: string[];
  /** Pointers dropped for not being plain repo-relative paths. */
  droppedPointers: string[];
};

export type BriefError = {
  code: "required_over_budget";
  message: string;
  budgetTokens: number;
  requiredTokens: number;
};

export type BriefResult = { ok: true; text: string; report: BriefReport } | { ok: false; error: BriefError };

const RUN_ID = /^[A-Za-z0-9._-]{1,64}$/;
const SHA = /^[0-9a-f]{40,64}$/;

function validate(input: BriefInput): number {
  const budget = input.budgetTokens ?? DEFAULT_BUDGET_TOKENS;
  const bad = (m: string): never => {
    throw new ContextError("invalid_input", m);
  };
  if (!Number.isSafeInteger(budget) || budget < 1) bad("budgetTokens must be a positive integer");
  if (!RUN_ID.test(input.runId)) bad(`runId is not a one-line safe id: ${JSON.stringify(input.runId)}`);
  if (!Number.isSafeInteger(input.attempt) || input.attempt < 1) bad("attempt must be a positive integer");
  if (!SHA.test(input.baseSha)) bad("baseSha must be a full lowercase hex SHA");
  if (!safePointer(input.skill.path)) bad(`skill.path is not a plain repo path: ${JSON.stringify(input.skill.path)}`);
  for (const l of input.lessons) if (!safePointer(l.path)) bad(`lesson path is not a plain repo path: ${JSON.stringify(l.path)}`);
  if (input.knowledgeIndex !== undefined && !safePointer(input.knowledgeIndex)) bad(`knowledge.index is not a plain repo path: ${JSON.stringify(input.knowledgeIndex)}`);
  return budget;
}

function pointersOf(handoffs: readonly NumberedHandoff[], index: string | undefined): { pointers: string[]; dropped: string[]; omitted: number } {
  const pointers: string[] = [];
  const dropped: string[] = [];
  const seen = new Set<string>();
  let omitted = 0;
  for (const ptr of ["AGENTS.md", ...[...handoffs].reverse().flatMap((h) => h.handoff.context_pointers)]) {
    if (seen.has(ptr) || ptr === index) continue;
    seen.add(ptr);
    if (!safePointer(ptr)) {
      if (dropped.length < CAPS.droppedPointers) dropped.push(ptr);
    } else if (pointers.length >= CAPS.pointers) omitted++;
    else pointers.push(ptr);
  }
  return { pointers, dropped, omitted };
}

function prepare(input: BriefInput): { parts: Parts; report: Pick<BriefReport, "omitted" | "droppedPointers"> } {
  const truncated = new Set<string>();
  const handoffs = [...input.handoffs].sort((a, b) => a.number - b.number);
  const latest = (stage: Handoff["stage"]): Handoff | null => handoffs.findLast((h) => h.handoff.stage === stage)?.handoff ?? null;
  const verify = input.lastVerify === null ? null : condenseVerify(input.lastVerify, truncated);
  const p = pointersOf(handoffs, input.knowledgeIndex);
  // Spec 5.6: an evaluator gets task, contract, diff and evidence. The implementer's decisions and dead ends are
  // self-justification, so an evaluate brief has no item 4.
  const learned = input.stage === "evaluate" ? { entries: [], omitted: 0 } : mergeLearned(handoffs, truncated);
  const sorted = [...input.lessons].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.text < b.text ? -1 : a.text > b.text ? 1 : 0));
  const lessons = sorted.slice(0, CAPS.lessons).map((l) => {
    const c = clip(sanitize(l.text), LIMITS.lesson);
    if (c.clipped) truncated.add("lesson");
    return { path: l.path, text: c.text };
  });
  const parts: Parts = {
    runId: input.runId, stage: input.stage, attempt: input.attempt, baseSha: input.baseSha, skill: input.skill, index: input.knowledgeIndex, stepsPerRun: input.stepsPerRun,
    task: input.task, contractMd: input.contractMd, progress: input.progress, previousHandoffInvalid: input.previousHandoffInvalid === true,
    same: latest(input.stage), verdict: input.stage === "evaluate" ? null : latest("evaluate"),
    overview: verify?.overview ?? "", learned: learned.entries, verify: verify?.entries ?? [], lessons, pointers: p.pointers, truncated,
  };
  return { parts, report: { omitted: { learned: learned.omitted, lessons: sorted.length - lessons.length, pointers: p.omitted }, droppedPointers: p.dropped } };
}

type Fit = { text: string; kept: Kept; note: NoteLevel };

/** Smallest number of cuts, found by bisection, whose render with this note fits. Cost: O(log n) renders. */
function searchCuts(parts: Parts, budget: number, note: NoteLevel): Fit | null {
  let lo = 1;
  let hi = totalEntries(parts);
  let best: Fit | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const kept = keptAfter(parts, mid);
    const text = renderBrief(parts, kept, note);
    if (estimateTokens(text) <= budget) {
      best = { text, kept, note };
      hi = mid - 1;
    } else lo = mid + 1;
  }
  return best;
}

/**
 * Pick the fullest brief that fits: no cut, else the fewest whole-entry cuts (7 up to 4) with the full note, else
 * with the short note, else every cuttable entry gone with only the fixed one-line note. That last step is items 1 to 3
 * plus the fixed line,
 * which is also exactly what `requiredTokens` measures, so a budget that fits items 1 to 3 never fails.
 */
function fit(parts: Parts, budget: number): { fit: Fit; requiredTokens: number } | { requiredTokens: number } {
  const none = keptAfter(parts, totalEntries(parts));
  const requiredText = renderBrief(parts, none, "fixed");
  const requiredTokens = estimateTokens(requiredText);
  if (requiredTokens > budget) return { requiredTokens };
  const whole = keptAfter(parts, 0);
  const all = renderBrief(parts, whole, "fixed");
  if (estimateTokens(all) <= budget) return { fit: { text: all, kept: whole, note: "fixed" }, requiredTokens };
  const found = searchCuts(parts, budget, "full") ?? searchCuts(parts, budget, "short");
  return { fit: found ?? { text: requiredText, kept: none, note: "fixed" }, requiredTokens };
}

/**
 * Build the brief of spec 5.3. Pure: every input is an argument, the output depends on nothing else (no clock,
 * no locale, no file system), so equal input gives equal bytes. Untrusted text is fenced with a content-derived
 * delimiter (fence.ts). Items 1 to 3 are never cut; when they alone exceed the budget the result is the typed
 * error `required_over_budget`. Otherwise whole entries are cut from item 7 up to item 4 and the brief says so.
 */
export function buildBrief(input: BriefInput): BriefResult {
  const budget = validate(input);
  const { parts, report } = prepare(input);
  const r = fit(parts, budget);
  if (!("fit" in r)) {
    return {
      ok: false,
      error: {
        code: "required_over_budget", budgetTokens: budget, requiredTokens: r.requiredTokens,
        message: `Items 1 to 3 (role, task and contract, progress and handoff) need about ${r.requiredTokens} tokens, over the budget of ${budget}. They are never cut: shorten the task or the contract, or raise the budget.`,
      },
    };
  }
  const { text, kept, note } = r.fit;
  return {
    ok: true, text,
    report: {
      budgetTokens: budget, estimatedTokens: estimateTokens(text), requiredTokens: r.requiredTokens, cut: cutItems(parts, kept), noteLevel: cutItems(parts, kept).length === 0 ? "none" : note,
      omitted: report.omitted, truncated: [...parts.truncated].sort(), droppedPointers: report.droppedPointers,
    },
  };
}
