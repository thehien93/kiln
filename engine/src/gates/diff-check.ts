import { runGit } from "../git/index.ts";
import { assertSha } from "../git/validate.ts";
import { ATTR_SOURCE, DIFF_PINS } from "../git/read.ts";
import { parsePatch } from "./patch-parse.ts";
import type { PatchLine } from "./patch-parse.ts";
import { FOCUS_PATTERNS, SKIP_PATTERNS, SUPPRESSION_PATTERNS, TEST_DECLARATION, isTestPath } from "./patterns.ts";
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

function factsForAdded(l: PatchLine): DiffFact[] {
  const out: DiffFact[] = [];
  const add = (kind: DiffFactKind): void => {
    out.push({ kind, path: l.path, line: l.line, text: clip(l.text) });
  };
  if (isTestPath(l.path)) {
    if (SKIP_PATTERNS.some((re) => re.test(l.text))) add("test_skipped");
    if (FOCUS_PATTERNS.some((re) => re.test(l.text))) add("test_focused");
  }
  for (const { kind, re } of SUPPRESSION_PATTERNS) if (re.test(l.text)) add(kind);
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
    ...lines.filter((l) => l.side === "added").flatMap(factsForAdded),
  ];
  return { facts: facts.slice(0, MAX_FACTS), truncated: facts.length > MAX_FACTS };
}
