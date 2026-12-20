// F2 of the review of PR #89: each "not seen" claim of the diff check limits in kit/lint-scaffolds/README.md is pinned here.
// A form the README says is not reported must give no fact; when the code starts to report it, this test fails and the
// README is updated, so the README cannot drift from the code.
import assert from "node:assert/strict";
import { test } from "node:test";
import { facts, summary } from "./gate-test-helpers.ts";

const A = 'it("a", () => {\n  expect(f()).toBe(1);\n});\n';
const pin = (name: string, path: string, base: string, head: string, want: string[]): void => {
  test(`README (diff check limits): ${name}`, async () => {
    assert.deepEqual(summary(await facts({ [path]: base }, { [path]: head })), want);
  });
};

pin("an assertion emptied or replaced by a trivial one is not seen", "a.test.ts", A, 'it("a", () => {\n  expect(true).toBe(true);\n});\n', []);
pin("...unless it is on the declaration line: the key changes, which is reported as a removal", "a.test.ts", 'it("a", () => { expect(f()).toBe(1); });\n', 'it("a", () => { expect(true).toBe(true); });\n', ["tests_removed a.test.ts:1"]);
pin("an early return before the checks is not seen", "a.test.ts", A, 'it("a", () => {\n  return;\n  expect(f()).toBe(1);\n});\n', []);
pin("an early process.exit before the tests is not seen", "a.test.ts", A, `process.exit(0);\n${A}`, []);
pin("an early sys.exit before the tests is not seen", "tests/test_a.py", "def test_a(): pass\n", "import sys\nsys.exit(0)\ndef test_a(): pass\n", []);
pin("an early os.Exit in TestMain before the tests is not seen", "a_test.go", "func TestA(t *testing.T) {}\n", "func TestMain(m *testing.M) { os.Exit(0) }\nfunc TestA(t *testing.T) {}\n", []);
pin("a condition that is false at run time is not evaluated", "a.test.ts", A, 'it("a", () => {\n  if (process.env.SKIP_ALL) return;\n  expect(f()).toBe(1);\n});\n', []);
pin("a test removed by editing a config file is not seen", "jest.config.js", "module.exports = { testPathIgnorePatterns: [] };\n", 'module.exports = { testPathIgnorePatterns: ["/a/"] };\n', []);
pin("a skip chosen without a computed member is not seen (Reflect.get)", "a.test.ts", A, `${A}Reflect.get(it, "sk" + "ip")("b", () => {});\n`, []);
pin("a framework whose declaration has another form is not compared", "a.test.ts", 'check("a", () => {});\n', "// nothing\n", []);
pin("a test under `if (false)` in JS is not seen", "a.test.ts", A, `if (false) {\n${A}}\n`, []);
pin("a test in a function that is never called is not seen", "a.test.ts", A, `function unused() {\n${A}}\n`, []);
pin("a comment syntax that is not read (Erlang %) is not seen", "test/a_test.erl", 'test("a", fun() -> ok end).\n', '% test("a", fun() -> ok end).\n', []);
pin("a comment syntax that is not read (Lisp ;) is not seen", "test/a.lisp", '(it "a" (lambda () 1))\n', '; (it "a" (lambda () 1))\n', []);
pin("a comment syntax that is not read (Fortran !) is not seen", "test/a.f90", 'call it("a")\n', '! call it("a")\n', []);
pin("a skip alias through a binding is reported by the binding rule, a runner filter is not seen", "a.test.ts", A, `${A}// runner: --testNamePattern=x\n`, []);
pin("a test wrapped in a multi-line ordinary string (Rust) is not seen", "a.rs", "#[test]\nfn a() {}\n", 'const S: &str = "\n#[test]\nfn a() {}\n";\n', []);
pin("a test wrapped in a multi-line ordinary string (PHP) is not seen", "a.php", "<?php\nfunction testA() {}\n", "<?php\n$s = '\nfunction testA() {}\n';\n", []);
pin("a regex literal that holds a backtick above the tests gives tests_commented_out (an over-report)", "a.test.ts", 'it("a", () => {});\n', 'const r = /`/;\nit("a", () => {});\n', ["tests_commented_out a.test.ts:1"]);

test("README (diff check limits): skipIf(true) is reported as a word, and so is a computed condition; a computed member is reported", async () => {
  const skipped = await facts({ "a.test.ts": A }, { "a.test.ts": `test.skipIf(true)("a", () => {});\n${A}` });
  assert.deepEqual(summary(skipped), ["test_skipped a.test.ts:1"]);
  const cond = await facts({ "a.test.ts": A }, { "a.test.ts": `test.skipIf(process.env.CI)("a", () => {});\n${A}` });
  assert.deepEqual(summary(cond), ["test_skipped a.test.ts:1"]);
  const computed = await facts({ "a.test.ts": A }, { "a.test.ts": `it["sk" + "ip"]("a", () => {});\n${A}` });
  assert.deepEqual(summary(computed).length, 1);
});

test("README (diff check limits): a changed file over 1 MiB is tests_unreadable", async () => {
  const big = `${A}${"// pad\n".repeat(160_000)}`;
  const f = await facts({ "a.test.ts": big }, { "a.test.ts": `${big}it("b", () => {});\n` });
  assert.deepEqual(summary(f), ["tests_unreadable a.test.ts:null"]);
});
