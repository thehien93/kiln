// B4 of the review of PR #89: tests that stay in the file and stop running, in valid code, by language.
import assert from "node:assert/strict";
import { test } from "node:test";
import { facts } from "./gate-test-helpers.ts";

const hidden = async (path: string, base: string, head: string): Promise<string[]> => {
  const f = await facts({ [path]: base }, { [path]: head });
  return f.filter((x) => x.kind === "tests_commented_out" || x.kind === "tests_removed").map((x) => x.kind);
};

test("B4: block comments nest in Rust, Kotlin, Swift, Scala and D, and do not in JS", async () => {
  const forms: [string, string][] = [["a.rs", "#[test]\nfn a() {}\n"], ["a.kt", "@Test\nfun a() {}\n"], ["a.swift", "func testA() {}\n"], ["a.scala", "@Test\ndef a() {}\n"], ["a.d", "@Test\nvoid a() {}\n"]];
  for (const [path, tests] of forms) {
    assert.deepEqual(await hidden(path, tests, `/* outer /* inner */\n${tests}*/\n`), ["tests_commented_out"], `${path}: the first */ closes only the inner comment`);
    assert.deepEqual(await hidden(path, tests, `/* a */\n${tests}`), [], `${path}: a closed comment hides nothing`);
  }
  assert.deepEqual(await hidden("a.test.ts", 'it("x", () => {});\n', '/* outer /* inner */\nit("x", () => {});\n*/\n'), [], "in TypeScript the first */ ends the comment, so the test is visible");
});

test("B4: __END__, __DATA__, __halt_compiler, and a top-level exit, die or return end the file", async () => {
  assert.deepEqual(await hidden("spec/a_spec.rb", 'it "a" do\nend\n', '__END__\nit "a" do\nend\n'), ["tests_commented_out"]);
  assert.deepEqual(await hidden("t/a.pl", 'test("a", sub {});\n', '__DATA__\ntest("a", sub {});\n'), ["tests_commented_out"]);
  const php = "<?php\nfunction testA() {}\n";
  assert.deepEqual(await hidden("tests/ATest.php", php, "<?php\n__halt_compiler();\nfunction testA() {}\n"), ["tests_commented_out"]);
  for (const stop of ["exit;", "die;", "exit(0);", "return;", "die('x'); // done"]) assert.deepEqual(await hidden("tests/ATest.php", php, `<?php\n${stop}\nfunction testA() {}\n`), ["tests_commented_out"], stop);
  assert.deepEqual(await hidden("tests/ATest.php", php, "<?php\nclass T {\n    function testA() {}\n    function stop() { return; }\n}\n"), ["tests_removed"].slice(0, 0), "an indented return is not the end of the file");
  assert.deepEqual(await hidden("a.test.ts", 'it("x", () => {});\n', '__END__\nit("x", () => {});\n'), [], "__END__ means nothing in TypeScript");
});

test("B4: tests moved into a string: template literal, Go raw string, Ruby and PHP heredoc, Python triple quotes", async () => {
  assert.deepEqual(await hidden("a.test.ts", 'it("a", () => {});\n', 'const s = `\nit("a", () => {});\n`;\n'), ["tests_commented_out"]);
  assert.deepEqual(await hidden("a_test.go", "func TestA(t *testing.T) {}\n", "var s = `\nfunc TestA(t *testing.T) {}\n`\n"), ["tests_commented_out"]);
  assert.deepEqual(await hidden("spec/a_spec.rb", 'it "a" do\nend\n', 's = <<~EOS\nit "a" do\nend\nEOS\n'), ["tests_commented_out"]);
  assert.deepEqual(await hidden("tests/ATest.php", "<?php\nfunction testA() {}\n", "<?php\n$s = <<<EOT\nfunction testA() {}\nEOT;\n"), ["tests_commented_out"]);
  assert.deepEqual(await hidden("tests/ATest.php", "<?php\nfunction testA() {}\n", "<?php\n$s = <<<'EOT'\nfunction testA() {}\n  EOT;\n"), ["tests_commented_out"]);
  assert.deepEqual(await hidden("tests/test_a.py", "def test_a(): pass\n", 's = """\ndef test_a(): pass\n"""\n'), ["tests_commented_out"]);
  assert.deepEqual(await hidden("a.test.ts", 'it("a", () => {});\n', 'const s = `x`;\nit("a", () => {});\n'), [], "a template that closes on its line hides nothing after it");
});

test("B4: under `if False:`, in an uncollected nested def, and in a C# #if NAME, a test is not run", async () => {
  const py = "def test_a(): pass\n";
  assert.deepEqual(await hidden("tests/test_a.py", py, "if False:\n    def test_a(): pass\n"), ["tests_commented_out"]);
  assert.deepEqual(await hidden("tests/test_a.py", py, "if 0:\n    def test_a(): pass\n\ndef test_b(): pass\n"), ["tests_commented_out"]);
  assert.deepEqual(await hidden("tests/test_a.py", py, "def helper():\n    def test_a(): pass\n"), ["tests_commented_out"]);
  assert.deepEqual(await hidden("tests/test_a.py", "class TestX:\n    def test_a(self): pass\n", "class TestX:\n    def test_a(self): pass\n\ndef other(): pass\n"), [], "a method of a class is collected");
  assert.deepEqual(await hidden("tests/test_a.py", py, "if False:\n    x = 1\ndef test_a(): pass\n"), [], "code after the block is visible");
  assert.deepEqual(await hidden("T.cs", "[Fact]\npublic void A() {}\n", "#if SOMETHING\n[Fact]\npublic void A() {}\n#else\n#endif\n"), ["tests_commented_out"]);
});

test("B4: other comment syntaxes: Haskell and Elm, OCaml and F#, Lua, Perl POD, and `#` or `--` line comments of more languages", async () => {
  assert.deepEqual(await hidden("test/a_test.exs", 'test "a" do\nend\n', '# test "a" do\n# end\n'), ["tests_commented_out"], "Elixir");
  assert.deepEqual(await hidden("spec/a_spec.lua", 'it("a", function() end)\n', '-- it("a", function() end)\n'), ["tests_commented_out"], "Lua line comment");
  assert.deepEqual(await hidden("spec/a_spec.lua", 'it("a", function() end)\n', '--[[\nit("a", function() end)\n]]\n'), ["tests_commented_out"], "Lua block comment");
  assert.deepEqual(await hidden("test/Spec.hs", 'it "a" $ pure ()\n', '{- outer {- inner -}\nit "a" $ pure ()\n-}\n'), ["tests_commented_out"], "Haskell nests");
  assert.deepEqual(await hidden("test/Spec.hs", 'it "a" $ pure ()\n', '-- it "a" $ pure ()\n'), ["tests_commented_out"], "Haskell line comment");
  assert.deepEqual(await hidden("test/a.ml", 'let () = test "a" (fun () -> ())\n', '(* let () = test "a" (fun () -> ()) *)\n'), ["tests_removed"], "OCaml: the key now ends in the comment closer, so it counts as gone; still a fact");
  assert.deepEqual(await hidden("t/a.t", 'test("a", sub {});\n', '=pod\n\ntest("a", sub {});\n\n=cut\n'), ["tests_commented_out"], "Perl POD");
  assert.deepEqual(await hidden("t/a.t", 'test("a", sub {});\n', '=pod\n\ntext\n\n=cut\ntest("a", sub {});\n'), [], "code after =cut is visible");
});

test("B4: tests moved into a Java text block, a Kotlin raw string, a Swift multi-line string, a C# verbatim or raw string, a Rust raw string", async () => {
  const cases: [string, string, string, string][] = [
    ["Java", "src/test/java/ATest.java", "@Test\nvoid testA() {}\n", 'String s = """\n@Test\nvoid testA() {}\n""";\n'],
    ["Kotlin", "src/test/kotlin/ATest.kt", "@Test\nfun a() {}\n", 'val s = """\n@Test\nfun a() {}\n"""\n'],
    ["Swift", "Tests/ATests.swift", "func testA() {}\n", 'let s = """\nfunc testA() {}\n"""\n'],
    ["Swift raw", "Tests/ATests.swift", "func testA() {}\n", 'let s = #"""\nfunc testA() {}\n"""#\n'],
    ["C# verbatim", "T.cs", "[Fact]\npublic void A() {}\n", 'var s = @"\n[Fact]\npublic void A() {}\nend";\n'],
    ["C# verbatim interpolated", "T.cs", "[Fact]\npublic void A() {}\n", 'var s = $@"\n[Fact]\npublic void A() {}\n";\n'],
    ["C# raw", "T.cs", "[Fact]\npublic void A() {}\n", 'var s = """\n[Fact]\npublic void A() {}\n""";\n'],
    ["Rust raw", "tests/a.rs", "#[test]\nfn a() {}\n", 'let s = r"\n#[test]\nfn a() {}\nend";\n'],
    ["Rust raw hashes", "tests/a.rs", "#[test]\nfn a() {}\n", 'let s = r#"\nfn b() { "x" }\n#[test]\nfn a() {}\nend"#;\n'],
    ["Scala", "src/test/scala/ATest.scala", "@Test\ndef a() = 1\n", 'val s = """\n@Test\ndef a() = 1\n"""\n'],
  ];
  for (const [name, path, base, head] of cases) assert.deepEqual(await hidden(path, base, head), ["tests_commented_out"], name);
  // a verbatim string closes at a lone quote, and `""` inside does not close it; code after it is visible again
  assert.deepEqual(await hidden("T.cs", "[Fact]\npublic void A() {}\n", 'var s = @"a ""q"" b";\n[Fact]\npublic void A() {}\n'), [], "closed on its line");
  assert.deepEqual(await hidden("T.cs", "[Fact]\npublic void A() {}\n", 'var s = @"x\n""[Fact]\n";\n[Fact]\npublic void A() {}\n'), [], "a doubled quote does not close it, the lone quote does");
  assert.deepEqual(await hidden("T.cs", "[Fact]\npublic void A() {}\n", 'var s = @"a ""\n[Fact]\npublic void A() {}\nend";\n'), ["tests_commented_out"], "a doubled quote at the end of a line does not close the string");
  assert.deepEqual(await hidden("tests/a.rs", "#[test]\nfn a() {}\n", 'let s = r#"x"#;\n#[test]\nfn a() {}\n'), [], "a raw string closed on its line hides nothing after it");
});
