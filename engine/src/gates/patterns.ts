/**
 * What the diff check looks for (spec 2, 7.2: deleted or skipped tests, new lint and type suppressions).
 * A fact is a finding, not a verdict: its only use is to send the change to a person. So the scan over-reports on
 * purpose and never reads a file as code: every pattern runs on the raw text of an added line, with no lexer that a
 * hostile change could confuse (L23, L27). A word inside a string or comment is still a fact.
 */
export type DiffFactKind =
  | "test_deleted"
  | "tests_removed"
  | "test_skipped"
  | "test_focused"
  | "eslint_disable"
  | "ts_ignore"
  | "ts_expect_error"
  | "ts_nocheck"
  | "type_ignore"
  | "noqa"
  | "lint_suppressed";

/** Any path that names a test, a spec or an end-to-end suite anywhere in it. Broad on purpose: a miss hides a skipped test. */
const TEST_PATH = /test|spec|e2e|cypress|__mocks__|fixture/i;

export function isTestPath(path: string): boolean {
  return TEST_PATH.test(path);
}

/** Modifier words that skip a test or leave it pending, as whole tokens, in every test framework we know. */
export const SKIP_WORDS: readonly string[] = [
  "skip", "todo", "pending", "xit", "xdescribe", "xcontext", "xtest", "xspecify", "xexample", "fixme", "xfail",
  "skipIf", "skipif", "skipUnless", "skipTest", "runIf", "importorskip", "SkipTest", "expectedFailure",
  "markTestSkipped", "markTestIncomplete", "Disabled", "Ignore",
];
/** Modifier words that run only some tests. */
export const FOCUS_WORDS: readonly string[] = ["only", "focus", "fit", "fdescribe", "fcontext", "ftest", "fspecify", "fexample"];

const BOUNDARY = "(?<![A-Za-z0-9_$])";
const END = "(?![A-Za-z0-9_$])";
const alternation = (words: readonly string[]): RegExp => new RegExp(`${BOUNDARY}(?:${words.join("|")})${END}`);

export const SKIP_PATTERNS: readonly RegExp[] = [alternation(SKIP_WORDS), new RegExp(`${BOUNDARY}t\\.Skip[A-Za-z]*${END}`)];
export const FOCUS_PATTERNS: readonly RegExp[] = [alternation(FOCUS_WORDS)];

export const SUPPRESSION_PATTERNS: readonly { kind: DiffFactKind; re: RegExp }[] = [
  { kind: "eslint_disable", re: /eslint-disable/i },
  { kind: "ts_ignore", re: /@ts-ignore/i },
  { kind: "ts_expect_error", re: /@ts-expect-error/i },
  { kind: "ts_nocheck", re: /@ts-nocheck/i },
  { kind: "type_ignore", re: /type:\s*ignore/i },
  { kind: "noqa", re: /noqa/i },
  { kind: "lint_suppressed", re: /phpstan-ignore|phpcs:(?:ignore|disable)|pylint:\s*disable|rubocop:disable|NOLINT|@SuppressWarnings|codeCoverageIgnore|istanbul\s+ignore|c8\s+ignore/i },
];

/** A line that declares a test case. Used only to compare how many a file lost with how many it gained. */
export const TEST_DECLARATION =
  /^\s*(?:(?:it|test|specify|scenario|example)(?:\.\w+)*\s*[("'`]|(?:async\s+)?def\s+test_|func\s+Test\w|(?:public\s+)?function\s+test\w|@Test\b|\bit\s*\()/;
