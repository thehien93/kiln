import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { cleanup, commitFiles, initBare, tmp } from "../git/test-helpers.ts";
import type { Files } from "../git/test-helpers.ts";
import { diffCheck } from "./diff-check.ts";
import type { DiffFact } from "./diff-check.ts";
import { declaresTests, isTestPath, FOCUS_RULES, FOCUS_WORDS, OBSCURED_RULES, SKIP_EXTRA, SKIP_RULES, SKIP_WORDS, SUPPRESSION_RULES } from "./patterns.ts";
import { parsePatch, unquoteGitPath } from "./patch-parse.ts";

const TEST_FILE = 'import { it } from "node:test";\nit("works", () => {});\nit("also", () => {});\n';

/** The git test helper wants nested trees: turn "a/b.ts" keys into them. */
function nest(flat: Files): Files {
  const root: Files = {};
  for (const [path, value] of Object.entries(flat)) {
    const parts = path.split("/");
    let dir = root;
    for (const part of parts.slice(0, -1)) dir = (dir[part] ??= {}) as Files;
    dir[parts.at(-1) as string] = value;
  }
  return root;
}

async function facts(before: Files, after: Files): Promise<DiffFact[]> {
  const dir = await tmp();
  try {
    const git = await initBare(join(dir, "e.git"));
    const base = await commitFiles(git, nest(before));
    const head = await commitFiles(git, nest(after), { parent: base });
    return (await diffCheck(git, base, head)).facts;
  } finally {
    await cleanup(dir);
  }
}

const summary = (f: DiffFact[]): string[] => f.map((x) => `${x.kind} ${x.path}:${x.line}`);

test("a deleted test file is found", async () => {
  const f = await facts({ src: { "a.ts": "x\n" }, tests: { "a.test.ts": TEST_FILE } }, { src: { "a.ts": "x\n" } });
  assert.deepEqual(summary(f), ["test_deleted tests/a.test.ts:null"]);
});

test("a deleted non-test file is not a fact", async () => {
  assert.deepEqual(await facts({ "a.ts": "x\n", "b.ts": "y\n" }, { "a.ts": "x\n" }), []);
});

test("test cases removed from a file that stays are found, a rename of one case is not", async () => {
  const before = { "a.test.ts": TEST_FILE };
  const fewer = await facts(before, { "a.test.ts": 'import { it } from "node:test";\nit("works", () => {});\n' });
  assert.deepEqual(summary(fewer), ["tests_removed a.test.ts:3"]);
  const renamed = await facts(before, { "a.test.ts": TEST_FILE.replace("also", "renamed") });
  assert.deepEqual(renamed, []);
});

test("a newly skipped or focused test is found with its line", async () => {
  const after = {
    "a.test.ts": [
      'import { it, describe } from "node:test";',
      'it.skip("one", () => {});',
      'describe.only("two", () => {});',
      'xit("three", () => {});',
      'test.todo("four");',
      "",
    ].join("\n"),
  };
  const f = await facts({ "a.test.ts": 'import { it, describe } from "node:test";\n' }, after);
  assert.deepEqual(summary(f), [
    "test_skipped a.test.ts:2", "test_focused a.test.ts:3", "test_skipped a.test.ts:4", "test_skipped a.test.ts:5",
  ]);
});

test("skip markers of pytest, PHPUnit, unittest and Go are found, in test files only", async () => {
  const f = await facts({ "x.txt": "" }, {
    "tests/test_a.py": "@pytest.mark.skip(reason='x')\ndef test_a(): pass\n@pytest.mark.skipif(True, reason='x')\ndef test_b(): pass\n",
    "tests/AThingTest.php": "<?php\n$this->markTestSkipped('later');\n",
    "pkg/a_test.go": 't.Skip("later")\n',
    "src/helper.py": "@pytest.mark.skip\n",
  });
  assert.deepEqual(summary(f).sort(), [
    "test_skipped pkg/a_test.go:1", "test_skipped tests/AThingTest.php:2",
    "test_skipped tests/test_a.py:1", "test_skipped tests/test_a.py:3",
  ]);
});

test("a new eslint-disable is found in any code file", async () => {
  const f = await facts({ "src/a.ts": "const a = 1;\n" }, {
    "src/a.ts": "const a = 1;\n// eslint-disable-next-line no-console\nconsole.log(a);\n/* eslint-disable */\n",
  });
  assert.deepEqual(summary(f), ["eslint_disable src/a.ts:2", "eslint_disable src/a.ts:4"]);
});

test("a new @ts-ignore, @ts-expect-error, @ts-nocheck, type: ignore and noqa are each found", async () => {
  const f = await facts({ "src/a.ts": "const a = 1;\n" }, {
    "src/a.ts": "// @ts-nocheck\nconst a = 1;\n// @ts-ignore\nconst b: number = 'x';\n// @ts-expect-error\nconst c: number = 'y';\n",
    "src/b.py": "import x  # type: ignore\nimport y  # noqa: F401\n",
  });
  assert.deepEqual(summary(f), [
    "ts_nocheck src/a.ts:1", "ts_ignore src/a.ts:3", "ts_expect_error src/a.ts:5", "type_ignore src/b.py:1", "noqa src/b.py:2",
  ]);
});

test("suppressions that already existed, and prose that mentions them, are not new", async () => {
  const same = { "src/a.ts": "// @ts-ignore\nconst a = 1;\n" };
  assert.deepEqual(await facts(same, { "src/a.ts": "// @ts-ignore\nconst a = 2;\n" }), []);
  const f = await facts({ "x.txt": "" }, { "docs/lint.md": "Do not use @ts-ignore.\n" });
  assert.deepEqual(summary(f), ["ts_ignore docs/lint.md:1"], "raw text: a word in prose is a fact too");
});

test("a suppression inside a file with a NUL byte or an unusual name is still found", async () => {
  const f = await facts({ "x.txt": "" }, {
    "src/with space.ts": "// @ts-ignore\n",
    "src/ünï.ts": "// @ts-ignore\n",
    "src/bin.ts": Buffer.from("a\0\n// @ts-ignore\n"),
  });
  assert.deepEqual(summary(f).sort(), ["ts_ignore src/bin.ts:2", "ts_ignore src/with space.ts:1", "ts_ignore src/ünï.ts:1"]);
});

test("added content that looks like a diff header does not hide the next file", async () => {
  const f = await facts({ "x.txt": "" }, {
    "src/a.ts": "++ b/fake.ts\n",
    "src/z.ts": "// @ts-ignore\n",
  });
  assert.deepEqual(summary(f), ["ts_ignore src/z.ts:1"]);
});

test("nothing of the head is executed: attributes, drivers and hooks in the head are not read", async () => {
  const f = await facts({ "x.txt": "" }, {
    ".gitattributes": "*.ts diff=evil\n*.ts -diff\n",
    "src/a.ts": "// @ts-ignore\n",
  });
  assert.deepEqual(summary(f), ["ts_ignore src/a.ts:1"]);
});

test("a malformed sha is refused before git runs", async () => {
  await assert.rejects(diffCheck("/nonexistent", "--output=/x", "a".repeat(40)));
});

test("parsePatch and unquoteGitPath", () => {
  assert.equal(unquoteGitPath('"a\\tb\\303\\274.ts"'), "a\tbü.ts");
  assert.equal(unquoteGitPath("plain"), "plain");
  const patch = ["diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -3 +3,2 @@", "-old", "+new", "+newer", "\\ No newline at end of file", ""].join("\n");
  assert.deepEqual(parsePatch(patch), [
    { path: "x", line: 3, text: "old", side: "removed" },
    { path: "x", line: 3, text: "new", side: "added" },
    { path: "x", line: 4, text: "newer", side: "added" },
  ]);
});

/** [rule id, path, added line, kind]. One row per rule and form; the id names the list entry the row proves (L43). */
type Row = [id: string, path: string, line: string, kind: DiffFact["kind"]];
const S = "test_skipped";
const F = "test_focused";
const O = "test_obscured";

const CORPUS: Row[] = [
  // JS and TS: node:test, jest, vitest, mocha, jasmine, playwright, cypress, ava, qunit
  ["word:skip", "a.test.ts", 'it.skip("a", () => {});', S],
  ["word:skip", "a.test.ts", 'it\n  .skip("a")', S],
  ["word:skip", "a.test.ts", 'it.skip.each([1])("x", () => {})', S],
  ["word:skip", "a.test.ts", 'test("a", { skip: true }, () => {})', S],
  ["word:skip", "a.test.ts", "const { skip } = test;", S],
  ["word:skip", "a.test.ts", "const s = it.skip;", S],
  ["word:skip", "a.test.ts", 'QUnit.skip("a", () => {})', S],
  ["word:skip", "a.test.ts", 'this.skip();', S],
  ["word:skip", "a.test.ts", 'const r = /\'/; it.skip("a")', S],
  ["word:skip", "a.test.ts", "const r = /`/; it.skip('a')", S],
  ["word:skipIf", "a.test.ts", 'test.skipIf(isCI)("a", () => {})', S],
  ["word:runIf", "a.test.ts", 'test.runIf(false)("a", () => {})', S],
  ["word:todo", "a.test.ts", 'test.todo("a")', S],
  ["word:fixme", "a.test.ts", 'test.fixme("a")', S],
  ["word:failing", "a.test.ts", 'test.failing("a", () => {})', S],
  ["word:pending", "a.test.ts", 'it("a");  // pending: no body', S],
  ["word:xit", "a.test.ts", 'xit("a")', S],
  ["word:xit", "a.test.js", 'xit\n("a")', S],
  ["word:xdescribe", "a.test.ts", 'xdescribe("a", () => {})', S],
  ["word:xcontext", "a.test.ts", 'xcontext("a", () => {})', S],
  ["word:xtest", "a.test.ts", 'xtest("a", () => {})', S],
  ["word:only", "a.test.ts", 'describe.only("a", () => {})', F],
  ["word:only", "a.test.ts", 'test("a", { only: true }, () => {})', F],
  ["word:only", "a.test.ts", "const { only: o } = describe;", F],
  ["word:only", "a.test.ts", 'QUnit.only("a", () => {})', F],
  ["word:fit", "a.test.ts", 'fit("a")', F],
  ["word:fdescribe", "a.test.ts", 'fdescribe("a")', F],
  ["word:fcontext", "a.test.ts", 'fcontext("a")', F],
  ["word:ftest", "a.test.ts", 'ftest("a")', F],
  ["identifier-escape", "a.test.ts", 'it.\\u0073kip("a", () => {});', O],
  ["identifier-escape", "a.test.ts", "it.\\u{73}kip('a');", O],
  ["computed-member-of-test-function", "a.test.ts", 'test["sk" + "ip"]("a")', O],
  ["computed-member-of-test-function", "a.test.ts", "test?.[name]('a')", O],
  ["computed-member-of-test-function", "a.test.ts", 'const k = "skip"; it[k]("a")', O],
  // Python: pytest, unittest
  ["word:skip", "tests/test_a.py", "@pytest.mark.skip(reason='x')", S],
  ["word:skip", "tests/test_a.py", "@unittest.skip('x')", S],
  ["word:skipif", "tests/test_a.py", "@pytest.mark.skipif(True, reason='x')", S],
  ["word:xfail", "tests/test_a.py", "@pytest.mark.xfail", S],
  ["word:importorskip", "tests/test_a.py", "pytest.importorskip('x')", S],
  ["word:SkipTest", "tests/test_a.py", "raise unittest.SkipTest('x')", S],
  ["word:skipUnless", "tests/test_a.py", "@unittest.skipUnless(False, 'x')", S],
  ["word:skipTest", "tests/test_a.py", "self.skipTest('x')", S],
  ["word:expectedFailure", "tests/test_a.py", "@unittest.expectedFailure", S],
  ["word:collect_ignore", "tests/conftest.py", "collect_ignore = ['test_a.py']", S],
  ["word:collect_ignore_glob", "tests/conftest.py", "collect_ignore_glob = ['*_slow.py']", S],
  ["word:__test__", "tests/test_a.py", "__test__ = False", S],
  // PHP: PHPUnit, Pest
  ["word:markTestSkipped", "tests/AThingTest.php", "$this->markTestSkipped('x');", S],
  ["word:markTestIncomplete", "tests/AThingTest.php", "$this->markTestIncomplete('x');", S],
  ["php-requires-annotation", "tests/AThingTest.php", " * @requires PHP >= 99", S],
  ["php-Requires-attribute", "tests/AThingTest.php", "#[RequiresPhp('>= 99')]", S],
  ["php-Requires-attribute", "tests/AThingTest.php", "#[RequiresOperatingSystemFamily('Windows')]", S],
  ["php-skipOn", "tests/AThing.php", "it('a', function () {})->skipOnWindows();", S],
  ["word:skip", "tests/AThing.php", "it('a', function () {})->skip();", S],
  ["word:todo", "tests/AThing.php", "it('a')->todo();", S],
  ["word:only", "tests/AThing.php", "it('a', function () {})->only();", F],
  // Ruby: RSpec, Minitest, Test::Unit
  ["word:xit", "spec/a_spec.rb", 'xit "x" do', S],
  ["word:skip", "spec/a_spec.rb", 'skip "reason"', S],
  ["word:skip", "spec/a_spec.rb", 'it "x", :skip do', S],
  ["word:pending", "spec/a_spec.rb", 'pending "reason"', S],
  ["word:xdescribe", "spec/a_spec.rb", 'xdescribe "x" do', S],
  ["word:xspecify", "spec/a_spec.rb", 'xspecify "x" do', S],
  ["word:xexample", "spec/a_spec.rb", 'xexample "x" do', S],
  ["word:xscenario", "spec/a_spec.rb", 'xscenario "x" do', S],
  ["word:omit", "test/a_test.rb", 'omit "later"', S],
  ["word:pend", "test/a_test.rb", 'pend "later"', S],
  ["word:omit_if", "test/a_test.rb", "omit_if RUBY_VERSION < '3'", S],
  ["word:omit_unless", "test/a_test.rb", "omit_unless windows?", S],
  ["word:fit", "spec/a_spec.rb", 'fit "x" do', F],
  ["word:focus", "spec/a_spec.rb", 'it "x", :focus do', F],
  ["word:focus", "spec/a_spec.rb", 'it "x", focus: true do', F],
  ["word:fspecify", "spec/a_spec.rb", 'fspecify "x" do', F],
  ["word:fexample", "spec/a_spec.rb", 'fexample "x" do', F],
  ["word:fscenario", "spec/a_spec.rb", 'fscenario "x" do', F],
  ["word:fdescribe", "spec/a_spec.rb", 'fdescribe "x" do', F],
  // Go
  ["go-Skip-member", "pkg/a_test.go", "t.Skip()", S],
  ["go-Skip-member", "pkg/a_test.go", 't.Skipf("x %d", 1)', S],
  ["go-Skip-member", "pkg/a_test.go", "t.SkipNow()", S],
  ["go-Skip-member", "pkg/a_test.go", "s.T().Skip()", S],
  ["go-Skip-member", "pkg/a_test.go", 'b.Skip("benchmark")', S],
  ["go-Skip-member", "pkg/a_test.go", "tb.Skipf(\"x\")", S],
  ["go-build-tag", "pkg/a_test.go", "//go:build ignore", S],
  ["go-build-tag", "pkg/a_test.go", "// +build ignore", S],
  // Java, Kotlin: JUnit 4 and 5, TestNG
  ["word:Ignore", "src/test/ATest.java", "@Ignore", S],
  ["java-Disabled-family", "src/test/ATest.java", '@Disabled("later")', S],
  ["java-Disabled-family", "src/test/ATest.java", '@DisabledOnOs(OS.WINDOWS)', S],
  ["java-Disabled-family", "src/test/ATest.java", '@DisabledIfEnvironmentVariable(named = "CI", matches = ".*")', S],
  ["java-Disabled-family", "src/test/ATest.java", "@DisabledForJreRange(min = JRE.JAVA_8)", S],
  ["java-Enabled-family", "src/test/ATest.java", '@EnabledIf("later")', S],
  ["java-Enabled-family", "src/test/ATest.java", "@EnabledOnOs(OS.LINUX)", S],
  ["java-Enabled-family", "src/test/ATest.java", '@EnabledIfSystemProperty(named = "a", matches = "b")', S],
  ["java-testng-disabled", "src/test/ATest.java", "@Test(enabled = false)", S],
  ["java-Assumptions", "src/test/ATest.java", "Assumptions.assumeTrue(false);", S],
  ["java-Assumptions", "src/test/ATest.java", "Assume.assumeFalse(true);", S],
  ["word:assumeTrue", "src/test/ATest.java", "assumeTrue(isCi());", S],
  ["word:assumeFalse", "src/test/ATest.java", "assumeFalse(isCi());", S],
  ["word:assumeThat", "src/test/ATest.java", "assumeThat(x, is(1));", S],
  ["word:assumingThat", "src/test/ATest.java", "assumingThat(x, () -> {});", S],
  // C#
  ["csharp-Skip-argument", "tests/ATests.cs", '[Fact(Skip = "later")]', S],
  ["csharp-Ignore-attribute", "tests/ATests.cs", "[Ignore]", S],
  ["word:Explicit", "tests/ATests.cs", "[Explicit]", S],
  ["csharp-Assert-Ignore", "tests/ATests.cs", 'Assert.Ignore("later");', S],
  // Suppressions, anywhere
  ["eslint-disable", "src/a.ts", "// eslint-disable-next-line no-console", "eslint_disable"],
  ["eslint-disable", "src/a.ts", "/* eslint-disable */", "eslint_disable"],
  ["eslint-disable", "src/a.ts", 'const s = "// eslint-disable";', "eslint_disable"],
  ["ts-ignore", "src/a.ts", "// @ts-ignore", "ts_ignore"],
  ["ts-ignore", "src/a.tsx", "{/* @ts-ignore */}", "ts_ignore"],
  ["ts-expect-error", "src/a.ts", "// @ts-expect-error", "ts_expect_error"],
  ["ts-nocheck", "src/a.ts", "// @ts-nocheck", "ts_nocheck"],
  ["type-ignore", "src/a.py", "import x  # type: ignore", "type_ignore"],
  ["type-ignore", "src/a.py", "import x  # type:ignore[attr]", "type_ignore"],
  ["type-ignore", "src/a.py", "import x  # type : ignore", "type_ignore"],
  ["noqa", "src/a.py", "import x  # noqa: F401", "noqa"],
  ["noqa", "src/a.py", "import x  # NOQA", "noqa"],
  ["mypy-ignore-errors", "src/a.py", "# mypy: ignore-errors", "type_ignore"],
  ["pyright-ignore", "src/a.py", "x = 1  # pyright: ignore", "type_ignore"],
  ["phpstan-ignore", "src/A.php", "// @phpstan-ignore-next-line", "lint_suppressed"],
  ["phpstan-ignore", "src/A.php", "// phpstan-ignore-line", "lint_suppressed"],
  ["phpcs-ignore", "src/A.php", "// phpcs:ignore Generic.Files", "lint_suppressed"],
  ["phpcs-ignore", "src/A.php", "// phpcs:disable", "lint_suppressed"],
  ["psalm-suppress", "src/A.php", "/** @psalm-suppress MixedAssignment */", "lint_suppressed"],
  ["pylint-disable", "src/a.py", "# pylint: disable=unused-import", "lint_suppressed"],
  ["rubocop-disable", "src/a.rb", "# rubocop:disable Metrics/MethodLength", "lint_suppressed"],
  ["rubocop-disable", "src/a.rb", "# rubocop: disable Metrics/MethodLength", "lint_suppressed"],
  ["rubocop-disable", "src/a.rb", "# rubocop:todo Style/Foo", "lint_suppressed"],
  ["nolint", "src/a.cpp", "int x = f(); // NOLINT", "lint_suppressed"],
  ["nolint", "pkg/a.go", "x := f() //nolint:errcheck", "lint_suppressed"],
  ["suppress-warnings", "src/A.java", '@SuppressWarnings("unchecked")', "lint_suppressed"],
  ["pragma-no-cover", "src/a.py", "def f():  # pragma: no cover", "lint_suppressed"],
  ["code-coverage-ignore", "src/A.php", "/** @codeCoverageIgnore */", "lint_suppressed"],
  ["istanbul-ignore", "src/a.ts", "/* istanbul ignore next */", "lint_suppressed"],
  ["c8-ignore", "src/a.ts", "/* c8 ignore next */", "lint_suppressed"],
  ["v8-ignore", "src/a.ts", "/* v8 ignore next */", "lint_suppressed"],
  ["biome-ignore", "src/a.ts", "// biome-ignore lint/suspicious/noExplicitAny: legacy", "lint_suppressed"],
  ["nosec", "src/a.py", "x = f()  # nosec", "lint_suppressed"],
  ["tslint-disable", "src/a.ts", "// tslint:disable-next-line", "lint_suppressed"],
  ["deno-lint-ignore", "src/a.ts", "// deno-lint-ignore no-explicit-any", "lint_suppressed"],
  ["pragma-warning-disable", "src/a.cs", "#pragma warning disable CS0168", "lint_suppressed"],
  ["stylelint-disable", "src/a.css", "/* stylelint-disable */", "lint_suppressed"],
  ["prettier-ignore", "src/a.ts", "// prettier-ignore", "lint_suppressed"],
  ["lint-ignore", "src/a.go", "//lint:ignore SA1019 legacy", "lint_suppressed"],
];

const ALL_RULES = [...SKIP_RULES, ...FOCUS_RULES, ...OBSCURED_RULES, ...SUPPRESSION_RULES];

/** One git repo for the whole corpus: row i is written to `r<i>/<path>`, so rows cannot hide each other. */
async function corpusFacts(rows: readonly Row[]): Promise<DiffFact[][]> {
  const files: Files = {};
  rows.forEach(([, path, line], i) => {
    files[`r${i}/${path}`] = `${line}\n`;
  });
  const f = await facts({ "x.txt": "" }, files);
  return rows.map((_, i) => f.filter((x) => x.path.startsWith(`r${i}/`)));
}

test("every corpus row is matched by the rule it names", () => {
  CORPUS.forEach(([id, , line], i) => {
    const rule = ALL_RULES.find((r) => r.id === id || (id.startsWith("word:") && r.id === id.slice(5)));
    assert.ok(rule, `row ${i} names an unknown rule ${id}`);
    assert.ok(line.split("\n").some((l) => rule.re.test(l)), `rule ${id} does not match its row ${JSON.stringify(line)}`);
  });
});

test("every corpus row gives the fact it names through diffCheck", async () => {
  const perRow = await corpusFacts(CORPUS);
  CORPUS.forEach(([id, path, , kind], i) => {
    assert.ok(perRow[i]?.some((x) => x.kind === kind), `${id} in ${path}: ${kind} missing from ${JSON.stringify(perRow[i])}`);
  });
});

test("L43: every entry of every list has a corpus row", () => {
  const rowIds = new Set(CORPUS.map((r) => r[0]));
  const missing = [...[...SKIP_WORDS, ...FOCUS_WORDS].map((w) => `word:${w}`), ...SKIP_EXTRA.map((r) => r.id), ...OBSCURED_RULES.map((r) => r.id), ...SUPPRESSION_RULES.map((r) => r.id)]
    .filter((id) => !rowIds.has(id));
  assert.deepEqual(missing, []);
  assert.equal(new Set(ALL_RULES.map((r) => r.id)).size, ALL_RULES.length, "rule ids are unique");
});

test("a skip or focus word in a non-test file is not a fact; a suppression is, anywhere", async () => {
  const f = await facts({ "x.txt": "" }, { "src/a.ts": "const o = { skip: 1, only: 2 };\n// eslint-disable-line\n" });
  assert.deepEqual(summary(f), ["eslint_disable src/a.ts:2"]);
});

test("whole tokens only: words that merely contain a modifier are not facts", async () => {
  const f = await facts({ "x.txt": "" }, { "a.test.ts": "const skipper = 1; const only_one = 2; const fitness = 3; const Ignored = 4;\n" });
  assert.deepEqual(f, []);
});

const TESTS_BEFORE = 'it("a", () => {});\nit("b", () => {});\n';

test("B4: wrapping tests in a block comment is a fact, because the head text shows a declaration inside the region", async () => {
  const f = await facts({ "a.test.ts": TESTS_BEFORE }, { "a.test.ts": `/*\n${TESTS_BEFORE}*/\n` });
  assert.deepEqual(summary(f).filter((x) => x.startsWith("tests_commented_out")), ["tests_commented_out a.test.ts:1"]);
  assert.match(f.find((x) => x.kind === "tests_commented_out")?.text ?? "", /test declaration at line 2/);
});

test("B4: a block comment that opens on the same line as a declaration, and a comment with no test inside, are told apart", async () => {
  const same = await facts({ "a.test.ts": TESTS_BEFORE }, { "a.test.ts": `/* it("a", () => {});\n*/\nit("b", () => {});\n` });
  assert.ok(same.some((x) => x.kind === "tests_commented_out"));
  const doc = await facts({ "a.test.ts": TESTS_BEFORE }, { "a.test.ts": `/* why this test exists */\n/**\n * helper doc\n */\n${TESTS_BEFORE}` });
  assert.deepEqual(doc.filter((x) => x.kind === "tests_commented_out"), []);
});

test("B4: =begin/=end and a triple-quoted string that start on an added line and contain a test are facts", async () => {
  const rb = await facts({ "spec/a_spec.rb": 'it "a" do\nend\n' }, { "spec/a_spec.rb": '=begin\nit "a" do\nend\n=end\n' });
  assert.ok(rb.some((x) => x.kind === "tests_commented_out"), JSON.stringify(rb));
  const py = await facts({ "tests/test_a.py": "def test_a():\n    pass\n" }, { "tests/test_a.py": '"""\ndef test_a():\n    pass\n"""\n' });
  assert.ok(py.some((x) => x.kind === "tests_commented_out"), JSON.stringify(py));
});

test("B4: when the head text cannot be read, an added opener that does not close on its line is reported alone", async () => {
  const big = `${"// filler line to make the file larger than the read limit\n".repeat(20_000)}`;
  const f = await facts({ "a.test.ts": big }, { "a.test.ts": `${big}/*\n` });
  const fact = f.find((x) => x.kind === "tests_commented_out");
  assert.match(fact?.text ?? "", /could not be read/);
});

test("B4: a file outside the known test paths is a test file when its text declares tests", async () => {
  const f = await facts({ "checks/a.ts": 'it("a", () => {});\n' }, { "checks/a.ts": 'it.skip("a", () => {});\n' });
  assert.ok(f.some((x) => x.kind === "test_skipped"), JSON.stringify(f));
  const notTest = await facts({ "x.txt": "" }, { "src/a.ts": "const o = { skip: 1 };\n" });
  assert.deepEqual(notTest, []);
});

test("B4: test paths are whole path words: latest, specification, special and aspect are not tests", () => {
  for (const p of ["src/latest.ts", "src/specification.ts", "src/special.ts", "src/aspect.ts", "src/contest.ts"]) assert.equal(isTestPath(p), false, p);
  for (const p of [
    "tests/a.ts", "a.test.ts", "spec/x.rb", "a_spec.rb", "src/__tests__/x.ts", "foo/e2e/x.ts", "src/test/ATest.java", "test_a.py", "a_test.go",
    "conftest.py", "cypress/x.cy.ts", "specs/a.ts", "fixture/a.ts", "fixtures/a.ts", "mock/a.ts", "pytest/a.py", "FooSpec.scala", "src/main/__mocks__/a.ts", "pkg/unittest/a.py", "tests/AThing.php", "src/FooTests.cs",
  ]) assert.equal(isTestPath(p), true, p);
});

test("a suppression that an old test line carried is not new; a test removed but not added is tests_removed on any path", async () => {
  const f = await facts({ "checks/a.ts": TESTS_BEFORE }, { "checks/a.ts": 'it("a", () => {});\n' });
  assert.deepEqual(summary(f), ["tests_removed checks/a.ts:2"]);
});

test("B3: every rule runs in about linear time on long adversarial lines (growth between two sizes, not a wall-clock limit)", () => {
  const best = (fn: () => void): number => {
    let min = Infinity;
    for (let k = 0; k < 5; k++) {
      const t = process.hrtime.bigint();
      fn();
      min = Math.min(min, Number(process.hrtime.bigint() - t) / 1e6);
    }
    return min;
  };
  const shapes: ((n: number) => string)[] = [
    (n) => " ".repeat(n), (n) => "it.".repeat(n / 3), (n) => "it[".repeat(n / 3), (n) => "@".repeat(n), (n) => "type ".repeat(n / 5),
    (n) => "a".repeat(n), (n) => "#[".repeat(n / 2), (n) => `${"it".repeat(n / 2)}(`, (n) => "x\\u".repeat(n / 3),
  ];
  const run = (text: string): void => {
    for (const r of [...SKIP_RULES, ...FOCUS_RULES, ...OBSCURED_RULES, ...SUPPRESSION_RULES]) r.re.test(text);
    declaresTests(text);
    isTestPath(text);
  };
  shapes.forEach((make, idx) => {
    run(make(5_000));
    const ratio = best(() => run(make(400_000))) / Math.max(best(() => run(make(50_000))), 0.5);
    assert.ok(ratio < 30, `shape ${idx}: 8x the input took ${ratio.toFixed(1)}x the time`);
  });
});
