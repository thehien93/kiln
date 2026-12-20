import { GitError, readFileAt, runGit } from "../git/index.ts";
import { assertSha } from "../git/validate.ts";
import { ATTR_SOURCE, DIFF_PINS } from "../git/read.ts";
import { parsePatch } from "./patch-parse.ts";
import type { PatchLine } from "./patch-parse.ts";
import { countKeys, hasDeclaration, REGION_MARKER, scanDeclarations } from "./declarations.ts";
import type { Reading } from "./declarations.ts";
import {
  FOCUS_RULES, OBSCURED_RULES, SKIP_RULES, SUPPRESSION_RULES, declaresTests, isTestPath,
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

/** Added lines of one path: modifier and suppression facts. */
async function factsForPath(gitDir: string, head: string, path: string, added: readonly PatchLine[]): Promise<DiffFact[]> {
  let isTest = isTestPath(path);
  let text: string | undefined;
  const needsText = !isTest ? added.some((l) => MODIFIER_WORD.test(l.text)) : false;
  if (needsText) text = await headText(gitDir, head, path);
  if (!isTest && needsText) isTest = text === undefined || declaresTests(text);
  const out = added.flatMap((l) => factsForAdded(l, isTest));
  return out;
}

async function addedFacts(gitDir: string, head: string, added: readonly PatchLine[]): Promise<DiffFact[]> {
  const byPath = new Map<string, PatchLine[]>();
  for (const l of added) byPath.set(l.path, [...(byPath.get(l.path) ?? []), l]);
  const out: DiffFact[] = [];
  for (const [path, lines] of byPath) out.push(...(await factsForPath(gitDir, head, path, lines)));
  return out;
}

async function addedPaths(gitDir: string, base: string, head: string): Promise<Set<string>> {
  const r = await runGit([...DIFF_PINS, ATTR_SOURCE, ...GIT_DIFF, "--name-only", "--diff-filter=A", "-z", base, head, "--"], {
    gitDir, maxOutputBytes: MAX_DIFF_BYTES,
  });
  return new Set(r.stdout.toString("utf8").split("\0").filter((p) => p !== ""));
}

/** Paths whose changed lines (either side) hold a declaration or a region marker: only these can change what is visible. */
function pathsToCompare(lines: readonly PatchLine[], skip: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  for (const l of lines) if (!skip.has(l.path) && (hasDeclaration(l.text) || REGION_MARKER.test(l.text))) out.add(l.path);
  return [...out];
}

/** Both texts of a path, or undefined when either cannot be read (too large, a submodule, an odd path). */
async function bothTexts(gitDir: string, base: string, head: string, path: string): Promise<[string, string] | undefined> {
  const [b, h] = await Promise.all([headText(gitDir, base, path), headText(gitDir, head, path)]);
  return b === undefined || h === undefined ? undefined : [b, h];
}

type Lost = Map<string, { gone: number; hidden: number; line: number }>;

/** Declarations visible in the base and not in the head under ONE reading of the regions (see declarations.ts). */
function lostUnder(path: string, base: string, head: string, reading: Reading): Lost {
  const visibleBefore = countKeys(scanDeclarations(path, base, reading).visible);
  const after = scanDeclarations(path, head, reading);
  const visibleAfter = countKeys(after.visible);
  const allAfter = countKeys(after.all.map((key) => ({ key, line: 0 })));
  const out: Lost = new Map();
  for (const [key, { count, line }] of visibleBefore) {
    const lost = count - (visibleAfter.get(key)?.count ?? 0);
    if (lost <= 0) continue;
    const hidden = Math.min(lost, Math.max((allAfter.get(key)?.count ?? 0) - (visibleAfter.get(key)?.count ?? 0), 0));
    out.set(key, { gone: lost - hidden, hidden, line });
  }
  return out;
}

/** The union of both readings (L66): a declaration lost under either one is reported, with the larger count. */
function lostDeclarations(path: string, base: string, head: string): Lost {
  const out: Lost = new Map();
  for (const reading of ["strict", "lenient"] as const) {
    for (const [key, e] of lostUnder(path, base, head, reading)) {
      const have = out.get(key);
      out.set(key, have === undefined ? e : { gone: Math.max(have.gone, e.gone), hidden: Math.max(have.hidden, e.hidden), line: Math.min(have.line, e.line) });
    }
  }
  return out;
}

/**
 * B2: the test declarations visible in the base text and not visible in the head text, whatever line caused it: a deleted
 * test, a deleted `*\/`, `=end` or closing triple quote, a `#if false`, a test swapped for another (a rename is a removal
 * plus an addition, so it is reported: a person decides). Counted per declaration text, not per file, so removing one test
 * while adding an unrelated one is still found. A file whose text cannot be read is a fact of its own.
 */
async function declarationFacts(gitDir: string, base: string, head: string, lines: readonly PatchLine[], skip: ReadonlySet<string>): Promise<DiffFact[]> {
  const out: DiffFact[] = [];
  for (const path of pathsToCompare(lines, skip)) {
    const texts = await bothTexts(gitDir, base, head, path);
    if (texts === undefined) {
      out.push({ kind: "tests_unreadable", path, line: null, text: "the base or head text could not be read, so the test declarations cannot be compared" });
      continue;
    }
    if (!isTestPath(path) && !declaresTests(texts[0]) && !declaresTests(texts[1])) continue;
    const lost = lostDeclarations(path, texts[0], texts[1]);
    const gone = { n: 0, line: 0, key: "" };
    const hidden = { n: 0, line: 0, key: "" };
    for (const [key, e] of lost) {
      for (const [bucket, n] of [[gone, e.gone], [hidden, e.hidden]] as const) {
        if (n > 0 && (bucket.n === 0 || e.line < bucket.line)) Object.assign(bucket, { line: e.line, key });
        bucket.n += n;
      }
    }
    if (gone.n > 0) out.push({ kind: "tests_removed", path, line: gone.line, text: clip(`${gone.n} test declaration(s) visible in the base are gone, first: ${gone.key}`) });
    if (hidden.n > 0) out.push({ kind: "tests_commented_out", path, line: hidden.line, text: clip(`${hidden.n} test declaration(s) visible in the base are inside a comment or disabled region now, first: ${hidden.key}`) });
  }
  return out;
}

/**
 * Spec 2 and 7.2: what the change from `base` to `head` does to the checks. Runs git plumbing in `engine.git`
 * (`gitDir`) and reads text: nothing from the change is executed, checked out or loaded as a git driver or
 * attribute. Facts, in order: deleted test files, test declarations that stopped being visible in a file that stays
 * (removed, or commented out, whichever line caused it), then added lines
 * with a skip or focus word (test paths) or a suppression marker (any file). Added lines are matched as raw text,
 * with no lexer: a word inside a string or comment is still a fact, because facts only send a change to a person.
 * A renamed test file is a deleted path and an added one; a move is therefore reported.
 * More than MAX_FACTS facts are cut and `truncated` is set.
 */
export async function diffCheck(gitDir: string, base: string, head: string): Promise<DiffCheckResult> {
  assertSha(base, "base sha");
  assertSha(head, "head sha");
  const [deleted, added, lines] = await Promise.all([deletedPaths(gitDir, base, head), addedPaths(gitDir, base, head), patchLines(gitDir, base, head)]);
  const skip = new Set([...deleted, ...added]); // a deleted path is test_deleted; a new one has no base text to compare
  const facts: DiffFact[] = [
    ...deleted.filter(isTestPath).map((path): DiffFact => ({ kind: "test_deleted", path, line: null, text: "" })),
    ...(await declarationFacts(gitDir, base, head, lines, skip)),
    ...(await addedFacts(gitDir, head, lines.filter((l) => l.side === "added"))),
  ];
  return { facts: facts.slice(0, MAX_FACTS), truncated: facts.length > MAX_FACTS };
}
