/**
 * What the diff check looks for (spec 2, 7.2: deleted or skipped tests, new lint and type suppressions).
 * A fact is a finding, never a verdict: a fact only raises the tier for a person, and whether a change is rejected is
 * W2-07's decision under spec 7.2. So the scan over-reports on purpose (L27 wins over L15 here) and never reads a file
 * as code: every pattern runs on the raw text of an added line, with no lexer a hostile change could confuse.
 * Each list entry has a corpus row in `diff-check.test.ts`; a test fails when one has none (L43).
 */
export type DiffFactKind =
  | "test_deleted"
  | "tests_removed"
  | "tests_commented_out"
  | "test_skipped"
  | "test_focused"
  | "test_obscured"
  | "eslint_disable"
  | "ts_ignore"
  | "ts_expect_error"
  | "ts_nocheck"
  | "type_ignore"
  | "noqa"
  | "lint_suppressed";

/** Whole path words that name a test. `latest`, `specification`, `special` and `aspect` are not among them. */
export const TEST_PATH_WORDS: ReadonlySet<string> = new Set([
  "test", "tests", "spec", "specs", "e2e", "cypress", "fixture", "fixtures", "mock", "mocks", "unittest", "pytest", "conftest",
]);

export function isTestPath(path: string): boolean {
  return path
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .some((w) => TEST_PATH_WORDS.has(w.toLowerCase()));
}

/** A test file by its text: it calls a test framework's declaration functions, whatever its path. */
export function declaresTests(text: string): boolean {
  return /(?<![\w$.])(?:describe|it|test|suite|context|specify|scenario)\s*(?:\.\w+\s*)*\(|def test_|func Test\w|@Test\b|function test\w|#\[Test\]/.test(text);
}

/** Modifier words that skip a test or leave it pending, matched as whole tokens. */
export const SKIP_WORDS: readonly string[] = [
  "skip", "todo", "pending", "fixme", "failing", "xfail", "xit", "xdescribe", "xcontext", "xtest", "xspecify", "xexample", "xscenario",
  "skipIf", "skipif", "skipUnless", "skipTest", "runIf", "importorskip", "SkipTest", "expectedFailure", "collect_ignore",
  "collect_ignore_glob", "__test__", "markTestSkipped", "markTestIncomplete", "omit", "pend", "omit_if", "omit_unless",
  "assumeTrue", "assumeFalse", "assumeThat", "assumingThat", "Ignore", "Explicit",
];
/** Modifier words that run only some tests. */
export const FOCUS_WORDS: readonly string[] = [
  "only", "focus", "fit", "fdescribe", "fcontext", "ftest", "fspecify", "fexample", "fscenario",
];

export type Rule = { id: string; re: RegExp };

const BOUNDARY = "(?<![A-Za-z0-9_$])";
const END = "(?![A-Za-z0-9_$])";
const word = (w: string): Rule => ({ id: w, re: new RegExp(`${BOUNDARY}${w}${END}`) });

/** Skip patterns that are not one bare word: members on any receiver and annotation families. */
export const SKIP_EXTRA: readonly Rule[] = [
  { id: "go-Skip-member", re: /\.Skip(?:f|Now)?(?![A-Za-z0-9_$])/ },
  { id: "go-build-tag", re: /\/\/\s*(?:go:build|\+build)\b/ },
  { id: "java-Disabled-family", re: /@Disabled\w*/ },
  { id: "java-Enabled-family", re: /@Enabled(?:If|On|For|In)\w*/ },
  { id: "java-testng-disabled", re: /enabled\s*=\s*false/ },
  { id: "java-Assumptions", re: /\bAssum(?:e|ptions)\s*\.\s*assum\w*/ },
  { id: "php-requires-annotation", re: /@requires\b/ },
  { id: "php-Requires-attribute", re: /#\[\s*Requires\w*/ },
  { id: "php-skipOn", re: /->skipOn\w*/ },
  { id: "csharp-Skip-argument", re: /\bSkip\s*=/ },
  { id: "csharp-Ignore-attribute", re: /\[\s*(?:Ignore|Explicit)\b/ },
  { id: "csharp-Assert-Ignore", re: /\bAssert\s*\.\s*(?:Ignore|Inconclusive)\b/ },
];

export const SKIP_RULES: readonly Rule[] = [...SKIP_WORDS.map(word), ...SKIP_EXTRA];
export const FOCUS_RULES: readonly Rule[] = FOCUS_WORDS.map(word);

/** A test modifier written so that no plain word shows: an identifier escape or a computed member of a test function. */
export const OBSCURED_RULES: readonly Rule[] = [
  { id: "identifier-escape", re: /\\u(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]+\})/ },
  { id: "computed-member-of-test-function", re: /(?<![A-Za-z0-9_$.])(?:it|test|describe|suite|context|specify|scenario)\s*(?:\?\.\s*)?\[/ },
];

export type SuppressionRule = Rule & { kind: DiffFactKind };
export const SUPPRESSION_RULES: readonly SuppressionRule[] = [
  { id: "eslint-disable", kind: "eslint_disable", re: /eslint-disable/i },
  { id: "ts-ignore", kind: "ts_ignore", re: /@ts-ignore/i },
  { id: "ts-expect-error", kind: "ts_expect_error", re: /@ts-expect-error/i },
  { id: "ts-nocheck", kind: "ts_nocheck", re: /@ts-nocheck/i },
  { id: "type-ignore", kind: "type_ignore", re: /type\s*:\s*ignore/i },
  { id: "noqa", kind: "noqa", re: /noqa/i },
  { id: "mypy-ignore-errors", kind: "type_ignore", re: /mypy\s*:\s*ignore-errors/i },
  { id: "pyright-ignore", kind: "type_ignore", re: /pyright\s*:\s*(?:ignore|basic)/i },
  { id: "phpstan-ignore", kind: "lint_suppressed", re: /phpstan-ignore/i },
  { id: "phpcs-ignore", kind: "lint_suppressed", re: /phpcs\s*:\s*(?:ignore|disable)/i },
  { id: "psalm-suppress", kind: "lint_suppressed", re: /psalm-suppress/i },
  { id: "pylint-disable", kind: "lint_suppressed", re: /pylint\s*:\s*disable/i },
  { id: "rubocop-disable", kind: "lint_suppressed", re: /rubocop\s*:\s*(?:disable|todo)/i },
  { id: "nolint", kind: "lint_suppressed", re: /nolint/i },
  { id: "suppress-warnings", kind: "lint_suppressed", re: /@Suppress(?:Warnings|Lint)/ },
  { id: "pragma-no-cover", kind: "lint_suppressed", re: /pragma\s*:\s*no\s+cover/i },
  { id: "code-coverage-ignore", kind: "lint_suppressed", re: /codeCoverageIgnore/ },
  { id: "istanbul-ignore", kind: "lint_suppressed", re: /istanbul\s+ignore/i },
  { id: "c8-ignore", kind: "lint_suppressed", re: /c8\s+ignore/i },
  { id: "v8-ignore", kind: "lint_suppressed", re: /v8\s+ignore/i },
  { id: "biome-ignore", kind: "lint_suppressed", re: /biome-ignore/i },
  { id: "nosec", kind: "lint_suppressed", re: /nosec|nosemgrep|NOSONAR/ },
  { id: "tslint-disable", kind: "lint_suppressed", re: /tslint\s*:\s*disable/i },
  { id: "deno-lint-ignore", kind: "lint_suppressed", re: /deno-lint-ignore/i },
  { id: "pragma-warning-disable", kind: "lint_suppressed", re: /#pragma\s+warning\s+disable/i },
  { id: "stylelint-disable", kind: "lint_suppressed", re: /stylelint-disable/i },
  { id: "prettier-ignore", kind: "lint_suppressed", re: /prettier-ignore/i },
  { id: "lint-ignore", kind: "lint_suppressed", re: /lint:ignore/i },
];

/** A line that declares a test case. Used only to compare how many a file lost with how many it gained. */
export const TEST_DECLARATION =
  /^\s*(?:(?:it|test|specify|scenario|example)(?:\.\w+)*\s*[("'`]|(?:async\s+)?def\s+test_|func\s+Test\w|(?:public\s+)?function\s+test\w|@Test\b|\bit\s*\()/;
