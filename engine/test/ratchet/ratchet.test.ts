import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { AGENT_INSTRUCTION_GLOBS, KIT_DIR, loadGuardrailPaths, loadManifestFields } from "../../src/guardrails/index.ts";
import { findWeakened, lineOf } from "./weakened.ts";

// Ratchet (docs/lessons/review-lessons.md G1, G2): guardrails only get stricter. These pinned lists may only
// change in the direction the comment says; a PR that edits them the other way is rejected in review.
const ROOT = new URL("../../../", import.meta.url).pathname;

/** kit/guardrail-paths may only GROW: every glob here must stay in the file. */
const PINNED_GUARDRAIL_GLOBS: readonly string[] = [
  "scripts/verify", "scripts/setup*", "Makefile", "GNUmakefile", "makefile", ".github/**", ".kiln/**",
  "**/.gitattributes", "**/.npmrc", "**/.pnpmfile.*", "pnpm-workspace.yaml", "**/.yarnrc*", "**/.yarn/**",
  "**/AGENTS*.md", "**/CLAUDE*.md", "**/.claude/**", "**/.codex/**", "**/.agents/**", "**/.mcp.json",
  "**/jest.config.*", "**/.eslintrc*", "**/eslint.config.*", "**/tsconfig*.json", "**/playwright.config.*",
  "packages/eslint-config/**", "**/vitest.config.*", "**/vitest.workspace.*", "**/vite.config.*",
  "**/babel.config.*", "**/.babelrc*", "**/biome.json*", "**/.prettierrc*", "**/prettier.config.*", "**/.mocharc*",
  "**/.nycrc*", "**/.eslintignore", "**/.prettierignore", "**/.dependency-cruiser.*", "**/cypress.config.*",
  "**/.nvmrc", "**/.node-version", "**/.tool-versions", "**/phpunit.xml*", "**/phpstan.neon*",
  "**/phpstan-baseline.*", "**/phpcs.xml*", "**/.phpcs.xml*", "**/pint.json", "**/psalm.xml*",
  "**/.php-cs-fixer*.php", "**/rector.php", "**/deptrac.*", "**/infection.json*", "**/pytest.ini", "**/tox.ini",
  "**/mypy.ini", "**/ruff.toml", "**/.ruff.toml", "**/setup.cfg", "**/.flake8", "**/next.config.*",
  "**/turbo.json", "**/nx.json", "**/.env.testing", "**/.env.test", "**/phpunit.*.xml", "**/psalm-baseline.xml",
  "**/ecs.php", "**/phpmd.xml*", "**/codeception.yml", "**/.php-version", "**/*.mk",
];

/** kit/manifest-fields may only SHRINK: a field taken from head is a field the PR controls in the base run. */
const PINNED_MANIFEST_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "package.json": [
    "name", "version", "dependencies", "devDependencies", "peerDependencies", "peerDependenciesMeta",
    "optionalDependencies", "dependenciesMeta", "bundleDependencies", "bundledDependencies", "overrides",
    "resolutions", "workspaces", "type", "main", "module", "browser", "types", "typings", "exports", "imports",
    "pnpm.overrides", "pnpm.packageExtensions", "pnpm.ignoredOptionalDependencies", "pnpm.peerDependencyRules",
  ],
  "composer.json": [
    "name", "type", "require", "require-dev", "conflict", "replace", "provide", "minimum-stability",
    "prefer-stable", "repositories", "autoload", "autoload-dev",
  ],
  "pnpm-workspace.yaml": [
    "packages", "catalog", "catalogs", "overrides", "ignoredOptionalDependencies", "packageExtensions",
  ],
};

/** AGENT_INSTRUCTION_GLOBS may only GROW. */
const PINNED_AGENT_GLOBS: readonly string[] = ["**/AGENTS*.md", "**/CLAUDE*.md", "**/.claude/**", "**/.codex/**", "**/.agents/**", "**/.mcp.json"];

/** The Kiln repo's own guardrail list (.kiln/guardrail-paths) may only GROW. */
const PINNED_KILN_REPO_GLOBS: readonly string[] = ["spec/**", "kit/**", "docs/lessons/**", "docs/specs/**"];

/** Lessons are never deleted or reworded (L17): sha256 of each rule's text in docs/lessons/review-lessons.md. Only additions. */
const PINNED_LESSONS: Readonly<Record<string, string>> = {
  G1: "57bca306427a6dd11f8f0f832321f4e7160e8c63f24b267418a83f820d935e6b",
  G2: "3b742b0d4bb7a83ad3cbb1c5fec24a8460e159c0c3b242212c2f76eeeba85004",
  G3: "bdd8fbab217b4ba28df45319a2d01ea4a5240617baad1317a031c5e4fe7cdcc1",
  L1: "4a55e5a31128e3d31df4d40784ebbea1ddcbf2eb7800cf7998f2c7b33850e1c0",
  L2: "7f146126a6a7a640d8cd1e112e534107dc1a2865d83fbcbbf06e945cbc123efd",
  L3: "71b90f28b2b7fce2853c6bdcd1faf21fdf04f8879e23fc1ddd9bcdc44170401c",
  L4: "c74477dff151121f3fab5492a2c2f48f6f4624beb75dee79105af75c3b62b4c9",
  L5: "9f8f40cd91088082de95801824de275606fde595a751d17138ecdfc69ec419a4",
  L6: "516e6cc49dda88415aa3897b811e71d518f2f715f3c6632eddf4d7ee71f33df6",
  L7: "c49dee757aec9fd9590a9e3428c30f13ec25e468f395f73a0d89817930e47062",
  L8: "91cbc6c6a35cdb3b1ba1ed28aeffbc2a0d7e3400235a4cc4136829fbddbe1e85",
  L9: "ff3196c41712d1859676d311094e0ba86fefbf0dff4624258dc81addd7bc1dfb",
  L10: "ebdf3e899d581c30196319db4eedc5054c5361cf5b52b2e7e803de62e13cca44",
  L11: "168973db823311fded17d4ef38c48719781981c57d4ca62f4d845acf2f97d636",
  L12: "f3f8a63de4c9d00dff6d1f44e2a45e2821344e6c8abdbd2fc4639a4353d6c7cb",
  L13: "3b61bd0aacb978108635c661af2f5a7a320a4da1fe7356c612b5d26b5eb86dba",
  L14: "4854d63cb569f268b97c3e40dbc3e4b4358b62f3c962a7750b895059a35a6f70",
  L15: "d26e76a3cd945f4d3e3f7ba9a850e2d15adf52366692a7bb37dd1c1e54b13425",
  L16: "e1ea4b1aca5a79870c733b64ea34327db0e925eee0a899dea218ea4ae1c5a0b0",
  L17: "710a827da15f2bdadf39869794d4cb934b8fd3dcf139213a34b37bc9220717c6",
  L18: "dddb0192ea434aa5c60304123819dc701f88dd98f5c6e076762a3f19d4e2ec9a",
  L19: "8696223a161a353c5c0eef8a6c9f4882ffe6b9731935d5ddba38de9578d900bb",
  L20: "43d3f032e78598eb79fc8c644a4036d208b4c0987dfae149e12e3292de659f45",
  L21: "6f2e8fa3ae1a09871b5c4f258dd8263a5a91e80f09c3b4041a55194e4f1433b9",
  L22: "26bb1709c5af00e298ece99b7afbe8e606731660b43247ed5546746dd380ce81",
};

/** A lesson's text: the bold G rule line, or the rule cell of an L row. */
function lessonTexts(md: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of md.split("\n")) {
    const m = /^- \*\*(G\d+)\.\s*(.+)$/.exec(line) ?? /^\| (L\d+) \| (.+?) \| [^|]+ \|$/.exec(line);
    if (m !== null) out.set(m[1] as string, (m[2] as string).trim());
  }
  return out;
}

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const dataLines = (text: string): string[] => text.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
const lessons = (): Map<string, string> => lessonTexts(readFileSync(join(ROOT, "docs/lessons/review-lessons.md"), "utf8"));

test("kit/guardrail-paths keeps every pinned glob", async () => {
  const globs = await loadGuardrailPaths(KIT_DIR);
  assert.deepEqual(PINNED_GUARDRAIL_GLOBS.filter((g) => !globs.includes(g)), []);
});

test("kit/manifest-fields takes no field from head beyond the pinned ones", async () => {
  const fields = await loadManifestFields(KIT_DIR);
  for (const [file, list] of Object.entries(fields)) {
    const pinned = PINNED_MANIFEST_FIELDS[file];
    assert.ok(pinned !== undefined, `new manifest section [${file}] takes fields from head`);
    assert.deepEqual(list.filter((f) => !pinned.includes(f)), [], `[${file}]`);
  }
});

test("AGENT_INSTRUCTION_GLOBS keeps every pinned glob", () => {
  assert.deepEqual(PINNED_AGENT_GLOBS.filter((g) => !AGENT_INSTRUCTION_GLOBS.includes(g)), []);
});

test("the Kiln repo guards its own spec, kit, lessons and design spec", () => {
  const globs = dataLines(readFileSync(join(ROOT, ".kiln/guardrail-paths"), "utf8"));
  assert.deepEqual(PINNED_KILN_REPO_GLOBS.filter((g) => !globs.includes(g)), []);
});

test("no lesson is deleted or reworded (L17)", () => {
  const texts = lessons();
  const changed = Object.entries(PINNED_LESSONS).filter(([id, hash]) => sha(texts.get(id) ?? "") !== hash);
  assert.deepEqual(changed.map(([id]) => id), []);
});

test("every lesson in the file is pinned: a new lesson adds its pin in the same PR", () => {
  assert.deepEqual([...lessons().keys()].filter((id) => !Object.hasOwn(PINNED_LESSONS, id)), []);
});

test("the reviewer's guardrail diff covers every guarded location of the Kiln repo (L18)", () => {
  const reviewer = readFileSync(join(ROOT, ".claude/agents/kiln-reviewer.md"), "utf8");
  const step = /^6\. .*$/m.exec(reviewer)?.[0] ?? "";
  const dirs = dataLines(readFileSync(join(ROOT, ".kiln/guardrail-paths"), "utf8")).map((g) => g.replace(/\*\*$/, ""));
  assert.ok(dirs.length > 0);
  assert.deepEqual(dirs.filter((d) => !new RegExp(`[\\s\`]${d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\`]`).test(step)), []);
});

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : testFiles(p);
    return e.isFile() && /\.test\.[cm]?[jt]s$/.test(e.name) ? [p] : [];
  });
}

test("no engine test is focused, skipped without a condition and a reason, or left as todo (G2)", () => {
  const hits = testFiles(join(ROOT, "engine")).flatMap((file) => {
    const src = readFileSync(file, "utf8");
    return findWeakened(src).map((w) => `${relative(ROOT, file)}:${lineOf(src, w.offset)} ${w.reason}`);
  });
  assert.deepEqual(hits, []);
});

// L14: multi-line, aliased, computed and reformatted forms, not only the one-line form.
const WEAK: readonly string[] = [
  'test.only("x", () => {})', 'it.skip("x")', 'describe.todo("x")', 'test . skip ("x")', 'suite.only("x", f)',
  'test("x", { only: true }, f)', 'test("x", { skip: true }, f)', 'test("x", { skip: "later" }, f)', 'test("x", { todo: true }, f)',
  'test("x", {\n  only: true,\n}, f)', 'test("x", {\n  todo: true,\n}, f)', 'test("x", { skip: true\n }, f)',
  'test("x", { skip: 1 }, f)', 'test("x", { skip: 1 === 1 }, f)', 'test("x", { skip: SKIP }, f)', 'test("x", { "only": true }, f)',
  'const o = { skip: true };\ntest("x", o, f)', 'test("x", { ...o }, f)', 'const t = test; t.skip("x")', 't.only("x", f)',
  'test["skip"]("x", f)', "test['only']('x', f)", "test.todo`x`", 'test("x", async (t) => { t.skip(); })',
  'test("x", async (t) => { t.skip("unconditional"); })', 'describe("x", { skip: true }, () => {})',
  't.test("x", { only: true }, f)', 'test(\n  "x",\n  {\n    skip:\n      true,\n  },\n  f,\n)',
  // Second review of PR #90 (L19): fewer arguments, aliases, any callee, shorthand and computed keys, other member forms.
  'test("x", { skip: true });', 'test({ skip: true }, f);', 'import { test as t } from "node:test"; t("x", { skip: true }, f);',
  'const t = test; t("x", { skip: true }, f);', 'run("x", { skip: true }, f)', 'const skip = true; test("x", { skip }, f);',
  'test("x", { only }, f)', 'test("x", { ["skip"]: true }, f)', 'test?.skip("x")', '(test).skip("x")', 'const { skip } = test; skip("x")',
  'x = y++ / 2; test.only("x", f)', 'const s = t.skip; s("x")', 'test?.["only"]("x", f)',
  'test("x", { skip: true && "r" }, f)', 'test("x", { skip: !!1 && "r" }, f)', 'if (true) t.skip("x");', '`${ test.only("x", f) }`',
  'const msg = `a ${b} ${test.skip("x")}`;',
  'import { test as t } from "node:test";\nconst o = { a: 1 };\nt("x", o, f)', 'const t = test;\nt("x", { ...o }, f)',
  // Third review of PR #90 (L21): indirect calls and empty reasons.
  'test("x", (t) => { t.skip.call(t); })', 'test("x", (t) => { Reflect.apply(t.skip, t, []); })', 'x.todo.apply(x, [])',
  'test("x", async (t: TestContext) => { const f = [t.skip]; f[0]("x"); })', 'test("x", { skip: x && "" }, f)',
  // Review of PR #93 (L22): every binding form, and a reason of spaces.
  'test("x", async (c) => { const { skip } = c; skip(); });', 'test("x", async ({ skip }) => { skip(); });',
  'const body = async (c) => { setTimeout(c.skip); };\ntest("x", body);', 'const body = async (c) => { Reflect.apply(c.skip, c, []); };\ntest("x", body);',
  'async function body(c) { c.skip(); }\ntest("x", body);', 'test("x", async (c) => { const { skip: s } = c; s(); });',
  'test("x", async ({ todo }) => { setTimeout(todo); });', 'test("x", { skip: x && " " }, f)', 'test("x", { skip: x ? "  " : false }, f)',
  'const why = gone && "   ";\ntest("x", { skip: why }, f)',
];
// L15: code that looks like the banned pattern but is legitimate.
const FINE: readonly string[] = [
  'test("x", { skip: !v.ok && "claude is not installed" }, f)', "if (err instanceof CliGone) t.skip(err.message);",
  'if (gone) {\n  t.skip("binary vanished");\n}', 'test("x", { skip: absent ? "no docker" : false }, f)', 'test("skip list", f)',
  'const rows = [{ todo: "a" }, { only: 1 }];', '// test.only("x")', '/* it.skip("x") */', 'const s = "test.only(x)";',
  "const re = /test\\.only\\(/;", 'test("x", { timeout: 5000 }, f)', 'test("x", { skip: false }, f)', "assert.ok(re.test(line), line);",
  'const skip = gone ? "no claude" : false;\ntest("x", { skip }, f)', 'scanTree(root, { skip: ["node_modules/"] })',
  'function opts({ skip }) { return skip; }', 'assert.equal(summary.skip, 0)', 'const n = x++ / 2;',
  'const msg = `skip ${count} of ${total}`;', 'const t = "${test.only}";', 'test("x", { skip: process.env.CI === undefined && "needs CI" }, f)',
  'test("x", () => { assert.equal(summary.skip, 0); })', 'test("x", (t) => { if (gone) t.skip("no binary"); })',
  'const { skip } = parse(args);\nassert.equal(skip, 2);', 'const body = async (c) => { if (gone) c.skip("no binary"); };\ntest("x", body);',
];

test("the weakened-test scan catches every L14 form and leaves legitimate code alone (L15)", () => {
  assert.deepEqual(WEAK.filter((src) => findWeakened(src).length === 0), []);
  assert.deepEqual(FINE.filter((src) => findWeakened(src).length > 0), []);
});
