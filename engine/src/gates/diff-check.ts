import { GitError, readFileAt, runGit } from "../git/index.ts";
import { assertSha } from "../git/validate.ts";
import { ATTR_SOURCE, DIFF_PINS } from "../git/read.ts";
import { parsePatch } from "./patch-parse.ts";
import type { PatchLine } from "./patch-parse.ts";
import {
  FOCUS_RULES, OBSCURED_RULES, SKIP_RULES, SUPPRESSION_RULES, TEST_DECLARATION, declaresTests, isTestPath,
} from "./patterns.ts";
import type { DiffFactKind } from "./patterns.ts";

/** One thing the diff did that weakens the checks. `line` is null when no single line carries it. */
export type DiffFact = { kind: DiffFactKind; path: string; line: number | null; text: string };
export type DiffCheckResult = { facts: DiffFact[]; truncated: boolean };

export const MAX_FACTS = 500;
const MAX_TEXT = 200;
const MAX_DIFF_BYTES = 128 * 1024 * 1024;

const GIT_DIFF = ["diff", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--text"];

async function deletedPaths(gitDir: string, base: string, head: string): Promise<string[]> {
  const r = await runGit([...DIFF_PINS, ATTR_SOURCE, ...GIT_DIFF, "--name-only", "--diff-filter=D", "-z", base, head, "--"], {
    gitDir, maxOutputBytes: MAX_DIFF_BYTES,
  });
  return r.stdout.toString("utf8").split("\0").filter((p) => p !== "");
}

async function patchLines(gitDir: string, base: string, head: string): Promise<PatchLine[]> {
  const r = await runGit([...DIFF_PINS, ATTR_SOURCE, ...GIT_DIFF, "-U0", base, head, "--"], {
    gitDir, maxOutputBytes: MAX_DIFF_BYTES,
  });
  return parsePatch(r.stdout.toString("utf8"));
}

const clip = (s: string): string => s.trim().slice(0, MAX_TEXT);

function factsForAdded(l: PatchLine, isTest: boolean): DiffFact[] {
  const out: DiffFact[] = [];
  const add = (kind: DiffFactKind): void => {
    out.push({ kind, path: l.path, line: l.line, text: clip(l.text) });
  };
  if (isTest) {
    if (SKIP_RULES.some((r) => r.re.test(l.text))) add("test_skipped");
    if (FOCUS_RULES.some((r) => r.re.test(l.text))) add("test_focused");
    if (OBSCURED_RULES.some((r) => r.re.test(l.text))) add("test_obscured");
  }
  for (const { kind, re } of SUPPRESSION_RULES) if (re.test(l.text)) add(kind);
  return out;
}

const MAX_HEAD_BYTES = 1024 * 1024;
const MODIFIER_WORD = new RegExp([...SKIP_RULES, ...FOCUS_RULES, ...OBSCURED_RULES].map((r) => r.re.source).join("|"));

/** The head's text of a file, or undefined when it cannot be read (too large, a submodule, a deleted path). */
async function headText(gitDir: string, head: string, path: string): Promise<string | undefined> {
  try {
    return (await readFileAt(gitDir, head, path, { maxBytes: MAX_HEAD_BYTES })).toString("utf8");
  } catch (e) {
    if (e instanceof GitError) return undefined;
    throw e;
  }
}

/** Opens a region that hides the lines after it: a block comment, `=begin`, or an odd number of triple quotes. */
function opener(text: string): "block" | "begin" | "triple" | undefined {
  const open = text.lastIndexOf("/*");
  if (open !== -1 && text.indexOf("*/", open + 2) === -1) return "block";
  if (/^=begin\b/.test(text)) return "begin";
  if ((text.match(/"""|\'\'\'/g) ?? []).length % 2 === 1) return "triple";
  return undefined;
}

function closes(kind: "block" | "begin" | "triple", line: string): boolean {
  if (kind === "block") return line.includes("*/");
  if (kind === "begin") return /^=end\b/.test(line);
  return /"""|\'\'\'/.test(line);
}

/**
 * Test declarations that an added line comments out. The head text is read when it can be (a precise answer: a region
 * that an added opener starts and that contains a declaration). When it cannot be read, an added opener that does not
 * close on its own line is reported alone: over-reporting, because nothing can be proven.
 */
function hiddenTests(added: readonly PatchLine[], text: string | undefined): DiffFact[] {
  const out: DiffFact[] = [];
  const lines = text?.split("\n");
  for (const l of added) {
    const kind = opener(l.text);
    if (kind === undefined) continue;
    const fact = (detail: string): DiffFact => ({ kind: "tests_commented_out", path: l.path, line: l.line, text: detail });
    if (lines === undefined) {
      out.push(fact(`a ${kind} comment opens here and the file could not be read: ${clip(l.text)}`));
      continue;
    }
    const inline = l.text.slice(l.text.lastIndexOf("/*") + 2);
    if (kind === "block" && TEST_DECLARATION.test(inline)) {
      out.push(fact(`a block comment that starts here contains a test declaration on the same line`));
      continue;
    }
    for (let i = l.line; i < lines.length; i++) {
      const line = lines[i] as string;
      if (TEST_DECLARATION.test(line)) {
        out.push(fact(`a ${kind} comment that starts here contains a test declaration at line ${i + 1}`));
        break;
      }
      if (closes(kind, line)) break;
    }
  }
  return out;
}

/** Added lines of one path: modifier and suppression facts, and tests commented out by a new region. */
async function factsForPath(gitDir: string, head: string, path: string, added: readonly PatchLine[]): Promise<DiffFact[]> {
  let isTest = isTestPath(path);
  let text: string | undefined;
  const needsText = !isTest ? added.some((l) => MODIFIER_WORD.test(l.text)) : false;
  const hasOpener = added.some((l) => opener(l.text) !== undefined);
  if (needsText || hasOpener) text = await headText(gitDir, head, path);
  if (!isTest && needsText) isTest = text === undefined || declaresTests(text);
  const out = added.flatMap((l) => factsForAdded(l, isTest));
  if (isTest || (text !== undefined && declaresTests(text))) out.push(...hiddenTests(added, text));
  return out;
}

async function addedFacts(gitDir: string, head: string, added: readonly PatchLine[]): Promise<DiffFact[]> {
  const byPath = new Map<string, PatchLine[]>();
  for (const l of added) byPath.set(l.path, [...(byPath.get(l.path) ?? []), l]);
  const out: DiffFact[] = [];
  for (const [path, lines] of byPath) out.push(...(await factsForPath(gitDir, head, path, lines)));
  return out;
}

function testsRemoved(lines: readonly PatchLine[], deleted: ReadonlySet<string>): DiffFact[] {
  const byPath = new Map<string, { removed: PatchLine[]; added: number }>();
  for (const l of lines) {
    if (deleted.has(l.path) || !TEST_DECLARATION.test(l.text)) continue;
    const entry = byPath.get(l.path) ?? { removed: [], added: 0 };
    if (l.side === "removed") entry.removed.push(l);
    else entry.added += 1;
    byPath.set(l.path, entry);
  }
  const out: DiffFact[] = [];
  for (const [path, { removed, added }] of byPath) {
    const first = removed[0];
    if (first !== undefined && removed.length > added) {
      out.push({ kind: "tests_removed", path, line: first.line, text: `${removed.length} test declarations removed, ${added} added` });
    }
  }
  return out;
}

/**
 * Spec 2 and 7.2: what the change from `base` to `head` does to the checks. Runs git plumbing in `engine.git`
 * (`gitDir`) and reads text: nothing from the change is executed, checked out or loaded as a git driver or
 * attribute. Facts, in order: deleted test files, test cases removed from a file that stays, then added lines
 * with a skip or focus word (test paths) or a suppression marker (any file). Added lines are matched as raw text,
 * with no lexer: a word inside a string or comment is still a fact, because facts only send a change to a person.
 * A renamed test file is a deleted path and an added one; a move is therefore reported.
 * More than MAX_FACTS facts are cut and `truncated` is set.
 */
export async function diffCheck(gitDir: string, base: string, head: string): Promise<DiffCheckResult> {
  assertSha(base, "base sha");
  assertSha(head, "head sha");
  const [deleted, lines] = await Promise.all([deletedPaths(gitDir, base, head), patchLines(gitDir, base, head)]);
  const deletedSet = new Set(deleted);
  const facts: DiffFact[] = [
    ...deleted.filter(isTestPath).map((path): DiffFact => ({ kind: "test_deleted", path, line: null, text: "" })),
    ...testsRemoved(lines, deletedSet),
    ...(await addedFacts(gitDir, head, lines.filter((l) => l.side === "added"))),
  ];
  return { facts: facts.slice(0, MAX_FACTS), truncated: facts.length > MAX_FACTS };
}
