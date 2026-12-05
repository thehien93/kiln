import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkImports, compileGlobSet, importTokens, loadGuardrailPaths, scanTreeImports } from "./index.ts";

const set = compileGlobSet(await loadGuardrailPaths());
const has = (...paths: string[]) => (p: string): boolean => paths.includes(p);
const reasons = (file: string, text: string, ...present: string[]): string[] => checkImports(file, text, set, has(...present)).map((v) => `${v.reason}:${v.target}`);

test("an import of a guarded file is fine; of an existing unguarded file it is a violation", () => {
  assert.deepEqual(reasons("CLAUDE.md", "@AGENTS.md\n", "AGENTS.md"), []);
  assert.deepEqual(reasons("pkg/CLAUDE.md", "See @../AGENTS.md and @.claude/rules/x.md", "AGENTS.md", "pkg/.claude/rules/x.md"), []);
  assert.deepEqual(reasons("CLAUDE.md", "@docs/evil.md", "docs/evil.md"), ["not_guarded:docs/evil.md"]);
  assert.deepEqual(reasons("pkg/CLAUDE.md", "@../docs/x.md", "docs/x.md"), ["not_guarded:../docs/x.md"]);
});

test("a token that names nothing in the tree is noise, not a violation (package names)", () => {
  assert.deepEqual(reasons("CLAUDE.md", "use @playwright/test and @types/node", "docs/a.md"), []);
  assert.deepEqual(reasons("CLAUDE.md", "@docs/evil.md", /* file absent */), []);
});

test("tokens that leave the repo are always violations, existing or not", () => {
  assert.deepEqual(reasons("CLAUDE.md", "@~/.claude/x.md @/etc/passwd @../outside.md").sort(), ["outside_repo:../outside.md", "outside_repo:/etc/passwd", "outside_repo:~/.claude/x.md"]);
  assert.deepEqual(reasons("a/CLAUDE.md", "@../../x.md"), ["outside_repo:../../x.md"]);
});

test("a path that normalises into an unguarded file is caught", () => {
  assert.deepEqual(reasons("CLAUDE.md", "@AGENTS.md/../docs/x.md", "docs/x.md"), ["not_guarded:AGENTS.md/../docs/x.md"]);
});

test("fences and code spans give no cover: four backticks, tildes, mixed markers, inline code", () => {
  const evil = "docs/evil.md";
  for (const text of [
    "````\n```\n@docs/evil.md\n```\n````",
    "~~~\n@docs/evil.md\n~~~",
    "```\n~~~\n```\n@docs/evil.md",
    "~~~\n```\n@docs/evil.md\n~~~",
    "```\n@docs/evil.md",
    "`@docs/evil.md`",
    "text `a` @docs/evil.md `b`",
    "[link](@docs/evil.md)",
  ]) assert.deepEqual(reasons("CLAUDE.md", text, evil), ["not_guarded:docs/evil.md"], text);
});

test("trailing punctuation: the literal token and the stripped one are both checked", () => {
  assert.deepEqual(reasons("CLAUDE.md", "read @docs/evil.md.", "docs/evil.md"), ["not_guarded:docs/evil.md"]);
  assert.deepEqual(reasons("CLAUDE.md", "read @docs/evil.md, then", "docs/evil.md"), ["not_guarded:docs/evil.md"]);
  assert.deepEqual(reasons("CLAUDE.md", "read @docs/evil.md.", "docs/evil.md."), ["not_guarded:docs/evil.md."]);
});

test("e-mail addresses and word-attached @ are not tokens", () => {
  assert.deepEqual(importTokens("me@example.com and a@b"), []);
  assert.deepEqual(importTokens("(@docs/d.md) `@docs/e.md` @@x"), ["docs/d.md)", "docs/e.md`", "@x"]); // raw; checkImports also tries the cut forms
});

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "kiln-imports-"));
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(root, p)), { recursive: true });
    writeFileSync(join(root, p), c);
  }
  return root;
}

test("scanTreeImports walks every guarded Markdown file, nested and chained", async () => {
  const root = tree({
    "CLAUDE.md": "@AGENTS.md\n",
    "AGENTS.md": "Rules. @docs/arch.md\n",
    "docs/arch.md": "plain doc\n",
    "pkg/sub/CLAUDE.local.md": "````\n@../../docs/arch.md\n````\n",
    ".claude/rules/r.md": "@../../NOPE.md use @playwright/test",
    "docs/not-guarded.md": "@docs/arch.md",
    "node_modules/x/CLAUDE.md": "@docs/arch.md",
  });
  try {
    symlinkSync("/etc/hosts", join(root, "CLAUDE.override.md"));
    const v = await scanTreeImports(root, set);
    assert.deepEqual(v.map((x) => `${x.file}:${x.target}:${x.reason}`), [
      "AGENTS.md:docs/arch.md:not_guarded",
      "pkg/sub/CLAUDE.local.md:../../docs/arch.md:not_guarded",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scanTreeImports: a clean tree has no violations", async () => {
  const root = tree({ "CLAUDE.md": "@AGENTS.md", "AGENTS.md": "# map", "docs/a.md": "see `@docs/b.md`" });
  try {
    assert.deepEqual(await scanTreeImports(root, set), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
