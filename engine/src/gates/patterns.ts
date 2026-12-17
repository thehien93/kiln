/**
 * What the diff check looks for (spec 2, 7.2: deleted or skipped tests, new lint and type suppressions).
 * A fact is a finding, not a verdict: week 2 records facts in the dossier, and a later stage maps them to tier `high`.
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
  | "noqa";

const TEST_PATH_PATTERNS: readonly RegExp[] = [
  /(^|\/)(tests?|__tests__|specs?|e2e)\//i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /(^|\/)test_[^/]*\.py$/i,
  /_test\.(py|go)$/i,
  /(^|\/)[^/]*Test\.(php|java|kt)$/,
  /_spec\.rb$/i,
  /(^|\/)conftest\.py$/i,
];

/** Names of test files. conftest.py counts: deleting it removes fixtures, but adding `skip` there is the risk. */
export function isTestPath(path: string): boolean {
  return TEST_PATH_PATTERNS.some((p) => p.test(path));
}

const DOC_EXT = /\.(md|mdx|markdown|txt|rst|adoc)$/i;

/** Suppression comments are only code when the file is not prose that talks about them. */
export function isProsePath(path: string): boolean {
  return DOC_EXT.test(path);
}

/** Matched against code with comments and string contents blanked, so the word "skip" in a test name or a comment never counts. */
export const SKIP_PATTERNS: readonly RegExp[] = [
  /\.(?:skip|todo|fixme)\b/, // it.skip, it?.skip, (it).skip, describe.skip, test.todo, test.fixme, this.skip(), also when `it` is on the previous line
  /(?<![\w.$])(?<!function\s)(?:skip|todo|fixme)\s*\(/, // a bare call: `const { skip } = test; skip("x")`, `import { skip } from "node:test"`
  /\{[^}]*\b(?:skip|todo|fixme)\b[^}]*\}\s*=\s*(?:it|test|describe|suite|context)\b/, // destructured alias
  /\b(?:xit|xtest|xdescribe|xcontext|xspecify)\s*\(/,
  /@pytest\.mark\.(?:skip|skipif|xfail)\b/,
  /\bpytest\.(?:skip|xfail)\s*\(/,
  /@unittest\.(?:skip|skipIf|skipUnless|expectedFailure)\b/,
  /\bself\.skipTest\s*\(/,
  /\bmarkTestSkipped\s*\(/,
  /\bmarkTestIncomplete\s*\(/,
  /->skip\s*\(/, // Pest
  /\bt\.Skip(?:f|Now)?\s*\(/,
  /@(?:Disabled|Ignore)\b/,
];

export const FOCUS_PATTERNS: readonly RegExp[] = [
  /\.only\b/,
  /\{[^}]*\bonly\b[^}]*\}\s*=\s*(?:it|test|describe|suite|context)\b/,
  /(?<![\w.$])(?<!function\s)only\s*\(/,
  /\b(?:fit|fdescribe|fcontext)\s*\(/,
];

/** Matched against code with strings kept (comments removed): `test["skip"]`, `it?.["only"]`, `` it[`skip`] ``. */
export const COMPUTED_SKIP_PATTERN = /\b(?:it|test|describe|suite|context)\s*(?:\?\.)?\[\s*(["'`])(?:skip|todo|fixme)\1\s*\]/;
export const COMPUTED_FOCUS_PATTERN = /\b(?:it|test|describe|suite|context)\s*(?:\?\.)?\[\s*(["'`])only\1\s*\]/;

export const SUPPRESSION_PATTERNS: readonly { kind: DiffFactKind; re: RegExp }[] = [
  { kind: "eslint_disable", re: /eslint-disable/ },
  { kind: "ts_ignore", re: /@ts-ignore\b/ },
  { kind: "ts_expect_error", re: /@ts-expect-error\b/ },
  { kind: "ts_nocheck", re: /@ts-nocheck\b/ },
  { kind: "type_ignore", re: /#\s*type:\s*ignore\b/ },
  { kind: "noqa", re: /#\s*noqa\b/i },
];

/** A line that declares a test case. Used only to compare how many a file lost with how many it gained. */
export const TEST_DECLARATION =
  /^\s*(?:(?:it|test)(?:\.\w+)*\s*\(|(?:async\s+)?def\s+test_|func\s+Test\w|(?:public\s+)?function\s+test\w|@Test\b|\bit\s*\()/;
