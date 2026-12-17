import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { cleanup, commitFiles, initBare, tmp } from "../git/test-helpers.ts";
import type { Files } from "../git/test-helpers.ts";
import { diffCheck } from "./diff-check.ts";
import type { DiffFact } from "./diff-check.ts";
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
  const f = await facts({ "x.txt": "" }, { "docs/lint.md": "Do not use @ts-ignore or eslint-disable.\n" });
  assert.deepEqual(f, []);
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
