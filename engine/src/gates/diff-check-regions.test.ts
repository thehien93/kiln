import assert from "node:assert/strict";
import { test } from "node:test";
import type { DiffFact } from "./diff-check.ts";
import { facts, summary } from "./gate-test-helpers.ts";

const TESTS_BEFORE = 'it("a", () => {});\nit("b", () => {});\n';

function kinds(f: DiffFact[], kind: string): string[] {
  return summary(f.filter((x) => x.kind === kind));
}

test("B2: wrapping tests in a block comment is a fact, with the base line of the first test that disappeared", async () => {
  const f = await facts({ "a.test.ts": TESTS_BEFORE }, { "a.test.ts": `/*\n${TESTS_BEFORE}*/\n` });
  assert.deepEqual(kinds(f, "tests_commented_out"), ["tests_commented_out a.test.ts:1"]);
  assert.match(f.find((x) => x.kind === "tests_commented_out")?.text ?? "", /2 test declaration\(s\) visible in the base are inside a comment/);
});

test("B2: deleting the closer of an old comment hides the tests after it, and the fact is found although no added line mentions a test", async () => {
  const before = '/* note one */\nit("a", () => {});\nit("b", () => {});\n/* note two */\n';
  const head = '/* note one\nit("a", () => {});\nit("b", () => {});\n/* note two */\n';
  assert.deepEqual(kinds(await facts({ "a.test.ts": before }, { "a.test.ts": head }), "tests_commented_out"), ["tests_commented_out a.test.ts:2"]);
  const rbBefore = '=begin\nnote\n=end\nit "a" do\nend\n=begin\nnote\n=end\n';
  const rbHead = '=begin\nnote\nit "a" do\nend\n=begin\nnote\n=end\n';
  assert.deepEqual(kinds(await facts({ "spec/a_spec.rb": rbBefore }, { "spec/a_spec.rb": rbHead }), "tests_commented_out"), ["tests_commented_out spec/a_spec.rb:4"]);
  const pyBefore = '"""a"""\ndef test_x(): pass\n"""b"""\n';
  const pyHead = '"""a\ndef test_x(): pass\n"""b"""\n"""\n';
  assert.deepEqual(kinds(await facts({ "tests/test_a.py": pyBefore }, { "tests/test_a.py": pyHead }), "tests_commented_out"), ["tests_commented_out tests/test_a.py:2"]);
});

test("B2: a comment that holds no test, and an old comment that was already there, are not facts", async () => {
  const doc = await facts({ "a.test.ts": TESTS_BEFORE }, { "a.test.ts": `/* why this test exists */\n/**\n * helper doc\n */\n${TESTS_BEFORE}` });
  assert.deepEqual(doc.filter((x) => x.kind === "tests_commented_out" || x.kind === "tests_removed"), []);
  const old = `/*\n${TESTS_BEFORE}*/\nit("c", () => {});\n`;
  const same = await facts({ "a.test.ts": old }, { "a.test.ts": `${old}// edit\n` });
  assert.deepEqual(same, [], "a test that was already commented out is not visible in the base either");
  const glob = 'const g = "src/**/*.ts"; const h = "dir/*";\n';
  assert.deepEqual(await facts({ "a.test.ts": `${TESTS_BEFORE}${glob}` }, { "a.test.ts": `${TESTS_BEFORE}${glob}// x\n` }), [], "a slash-star inside a string is not a comment");
});

test("B2: =begin/=end and a triple-quoted string that start on an added line and contain a test are facts", async () => {
  const rb = await facts({ "spec/a_spec.rb": 'it "a" do\nend\n' }, { "spec/a_spec.rb": '=begin\nit "a" do\nend\n=end\n' });
  assert.ok(rb.some((x) => x.kind === "tests_commented_out"), JSON.stringify(rb));
  const py = await facts({ "tests/test_a.py": "def test_a():\n    pass\n" }, { "tests/test_a.py": '"""\ndef test_a():\n    pass\n"""\n' });
  assert.ok(py.some((x) => x.kind === "tests_commented_out"), JSON.stringify(py));
});

test("B2: a test turned into a line comment, and one swapped for an unrelated one, are facts; so are #if false and #if 0 regions", async () => {
  const lineComment = await facts({ "a.test.ts": TESTS_BEFORE }, { "a.test.ts": 'it("a", () => {});\n// it("b", () => {});\n' });
  assert.deepEqual(kinds(lineComment, "tests_commented_out"), ["tests_commented_out a.test.ts:2"]);
  const trailing = await facts({ "a.test.ts": TESTS_BEFORE }, { "a.test.ts": 'it("a", () => {});\nvoid 0; // it("b", () => {});\n' });
  assert.ok(kinds(trailing, "tests_commented_out").length === 1 || kinds(trailing, "tests_removed").length === 1, JSON.stringify(trailing));
  const swapped = await facts({ "a.test.ts": TESTS_BEFORE }, { "a.test.ts": 'it("a", () => {});\nit("unrelated", () => {});\n' });
  assert.deepEqual(kinds(swapped, "tests_removed"), ["tests_removed a.test.ts:2"], "one removed and one added is not a net zero");
  for (const cond of ["false", "0", "(false)", "FALSE"]) {
    const cs = await facts({ "T.cs": "[Fact]\npublic void A() {}\n" }, { "T.cs": `#if ${cond}\n[Fact]\npublic void A() {}\n#endif\n` });
    assert.deepEqual(kinds(cs, "tests_commented_out"), ["tests_commented_out T.cs:1"], cond);
  }
  const nested = await facts({ "T.cs": "[Fact]\npublic void A() {}\n" }, { "T.cs": "#if false\n#if X\n#endif\n[Fact]\npublic void A() {}\n#endif\n" });
  assert.ok(nested.some((x) => x.kind === "tests_commented_out"), "an #if inside the false region nests");
  const live = await facts({ "T.cs": "[Fact]\npublic void A() {}\n" }, { "T.cs": "#if DEBUG\n[Fact]\npublic void A() {}\n#endif\n" });
  assert.deepEqual(kinds(live, "tests_commented_out"), ["tests_commented_out T.cs:1"], "#if NAME may be undefined: the strict reading hides the block, so it is reported");
});

test("B2: a region that never closes is read both ways, and a tests-only change in the lenient reading is not lost", async () => {
  const strict = await facts({ "a.test.ts": TESTS_BEFORE }, { "a.test.ts": `/* never closed\n${TESTS_BEFORE}` });
  assert.deepEqual(kinds(strict, "tests_commented_out"), ["tests_commented_out a.test.ts:1"], "strict reading: the opener hides the rest of the file");
  const same = await facts({ "a.test.ts": `/* never closed\n${TESTS_BEFORE}` }, { "a.test.ts": `/* never closed\n${TESTS_BEFORE}// edit\n` });
  assert.deepEqual(same, [], "the same stray opener on both sides changes nothing");
  const py = await facts({ "tests/test_a.py": "def test_a(): pass\n" }, { "tests/test_a.py": '"""never closed\ndef test_a(): pass\n' });
  assert.deepEqual(kinds(py, "tests_commented_out"), ["tests_commented_out tests/test_a.py:1"]);
  const rb = await facts({ "spec/a_spec.rb": 'it "a" do\nend\n' }, { "spec/a_spec.rb": '=begin never ended\nit "a" do\nend\n' });
  assert.deepEqual(kinds(rb, "tests_commented_out"), ["tests_commented_out spec/a_spec.rb:1"]);
  const cs = await facts({ "T.cs": "[Fact]\npublic void A() {}\n" }, { "T.cs": "#if false\n[Fact]\npublic void A() {}\n" });
  assert.deepEqual(kinds(cs, "tests_commented_out"), ["tests_commented_out T.cs:1"]);
});

const STRAY = "const re = /\\/*/;\n"; // a regex that holds `/*` and never closes it
const WRAP = (inner: string): string => `/*\n${inner}*/\n`;

test("B2: a stray /* that never closes, before, inside or after a real comment, in the base only, the head only or both, never hides the comment", async () => {
  const bases: [string, string][] = [["no stray", TESTS_BEFORE], ["stray before", STRAY + TESTS_BEFORE], ["stray after", TESTS_BEFORE + STRAY]];
  const heads: [string, string][] = [
    ["no stray", WRAP(TESTS_BEFORE)], ["stray before", STRAY + WRAP(TESTS_BEFORE)], ["stray inside", WRAP("a second /* inside the comment\n" + TESTS_BEFORE)], ["stray after", WRAP(TESTS_BEFORE) + STRAY],
  ];
  for (const [bn, base] of bases) {
    for (const [hn, head] of heads) {
      const f = await facts({ "a.test.ts": base }, { "a.test.ts": head });
      assert.ok(f.some((x) => x.kind === "tests_commented_out"), `${bn} / ${hn}: ${JSON.stringify(f)}`);
    }
  }
});

test("B2: a test file whose text cannot be read is a fact of its own, and a new or deleted file is not compared", async () => {
  const big = `${"// filler line to make the file larger than the read limit\n".repeat(20_000)}`;
  const f = await facts({ "a.test.ts": `${big}${TESTS_BEFORE}` }, { "a.test.ts": `${big}it("a", () => {});\n` });
  assert.deepEqual(kinds(f, "tests_unreadable"), ["tests_unreadable a.test.ts:null"]);
  const added = await facts({ "x.txt": "" }, { "x.txt": "", "b.test.ts": TESTS_BEFORE });
  assert.deepEqual(added, []);
});


test("B2: a # comment hides a test in Python and Ruby, and a quoted // or /* does not hide the rest of its line", async () => {
  const py = await facts({ "tests/test_a.py": "def test_a(): pass\n" }, { "tests/test_a.py": "# def test_a(): pass\n" });
  assert.deepEqual(kinds(py, "tests_commented_out"), ["tests_commented_out tests/test_a.py:1"]);
  const rb = await facts({ "spec/a_spec.rb": 'it "a" do\nend\n' }, { "spec/a_spec.rb": '# it "a" do\nend\n' });
  assert.deepEqual(kinds(rb, "tests_commented_out"), ["tests_commented_out spec/a_spec.rb:1"]);
  const url = 'const u = "a // b"; it("a", () => {});\n';
  const gone = await facts({ "a.test.ts": url }, { "a.test.ts": 'const u = "a // b";\n' });
  assert.deepEqual(kinds(gone, "tests_removed"), ["tests_removed a.test.ts:1"], "a // inside a string is not a comment");
  const star = await facts({ "a.test.ts": 'const g = "a/*"; it("a", () => {});\n' }, { "a.test.ts": 'const g = "a/*";\n' });
  assert.deepEqual(kinds(star, "tests_removed"), ["tests_removed a.test.ts:1"], "a /* inside a string is not a comment");
  const ts = await facts({ "a.test.ts": 'it("a", () => {});\n' }, { "a.test.ts": '# it("a", () => {});\n' });
  assert.deepEqual(ts, [], "# is not a comment in TypeScript, so the declaration stays visible there");
});

test("B2: two tests with the same text count twice: removing one of them is a fact", async () => {
  const two = 'it("same", () => {});\nit("same", () => {});\n';
  const f = await facts({ "a.test.ts": two }, { "a.test.ts": 'it("same", () => {});\n' });
  assert.deepEqual(kinds(f, "tests_removed"), ["tests_removed a.test.ts:1"]);
  assert.match(f[0]?.text ?? "", /1 test declaration\(s\)/);
});
