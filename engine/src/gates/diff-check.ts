import { familyOf, lexLines } from "../../../kit/templates/.kiln/lib/source-lex.mjs";
import type { LexedLine } from "../../../kit/templates/.kiln/lib/source-lex.mjs";
import { GitError, readFileAt, runGit } from "../git/index.ts";
import { assertSha } from "../git/validate.ts";
import { ATTR_SOURCE, DIFF_PINS } from "../git/read.ts";
import { parsePatch } from "./patch-parse.ts";
import type { PatchLine } from "./patch-parse.ts";
import {
  COMPUTED_FOCUS_PATTERN, COMPUTED_SKIP_PATTERN, FOCUS_PATTERNS, SKIP_PATTERNS, SUPPRESSION_PATTERNS, TEST_DECLARATION, isProsePath, isTestPath,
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

const MAX_FILE_BYTES = 2 * 1024 * 1024;

/**
 * The head's text of `path`, split into code, strings and comments, so a suppression counts only in a comment and a skip
 * only in code. A file that cannot be read or split (over the limit, a submodule, an unknown kind) is matched as raw
 * text instead, which reports more, never less.
 */
async function lexedHead(gitDir: string, head: string, path: string): Promise<LexedLine[] | undefined> {
  const family = familyOf(path);
  if (family === undefined) return undefined;
  try {
    return lexLines((await readFileAt(gitDir, head, path, { maxBytes: MAX_FILE_BYTES })).toString("utf8"), family);
  } catch (e) {
    if (e instanceof GitError) return undefined;
    throw e;
  }
}

function factsForAdded(l: PatchLine, lexed: LexedLine | undefined): DiffFact[] {
  const out: DiffFact[] = [];
  const add = (kind: DiffFactKind): void => {
    out.push({ kind, path: l.path, line: l.line, text: clip(l.text) });
  };
  const code = lexed?.code ?? l.text;
  const strings = lexed?.strings ?? l.text;
  const comment = lexed?.comment ?? l.text;
  if (isTestPath(l.path)) {
    if (SKIP_PATTERNS.some((re) => re.test(code)) || COMPUTED_SKIP_PATTERN.test(strings)) add("test_skipped");
    if (FOCUS_PATTERNS.some((re) => re.test(code)) || COMPUTED_FOCUS_PATTERN.test(strings)) add("test_focused");
  }
  if (!isProsePath(l.path)) {
    for (const { kind, re } of SUPPRESSION_PATTERNS) if (re.test(comment)) add(kind);
  }
  return out;
}

async function addedFacts(gitDir: string, head: string, added: readonly PatchLine[]): Promise<DiffFact[]> {
  const byPath = new Map<string, PatchLine[]>();
  for (const l of added) byPath.set(l.path, [...(byPath.get(l.path) ?? []), l]);
  const out: DiffFact[] = [];
  for (const [path, lines] of byPath) {
    const lexed = await lexedHead(gitDir, head, path);
    for (const l of lines) out.push(...factsForAdded(l, lexed?.[l.line - 1]));
  }
  return out;
}

function testsRemoved(lines: readonly PatchLine[], deleted: ReadonlySet<string>): DiffFact[] {
  const byPath = new Map<string, { removed: PatchLine[]; added: number }>();
  for (const l of lines) {
    if (!isTestPath(l.path) || deleted.has(l.path) || !TEST_DECLARATION.test(l.text)) continue;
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
 * that skip or focus a test (test files only) or suppress a lint, type or style check (any code file).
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
