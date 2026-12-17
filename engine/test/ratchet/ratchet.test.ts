import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { AGENT_INSTRUCTION_GLOBS, KIT_DIR, loadGuardrailPaths, loadManifestFields } from "../../src/guardrails/index.ts";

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
const PINNED_KILN_REPO_GLOBS: readonly string[] = ["spec/**", "kit/**", "docs/lessons/**"];

/** Lesson ids in docs/lessons/review-lessons.md: lessons are never deleted. */
const PINNED_LESSONS: readonly string[] = ["G1", "G2", "G3", ...Array.from({ length: 13 }, (_, i) => `L${i + 1}`)];

const dataLines = (text: string): string[] => text.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));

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

test("the Kiln repo guards its own spec, kit and lessons", () => {
  const globs = dataLines(readFileSync(join(ROOT, ".kiln/guardrail-paths"), "utf8"));
  assert.deepEqual(PINNED_KILN_REPO_GLOBS.filter((g) => !globs.includes(g)), []);
});

test("no lesson is deleted from docs/lessons/review-lessons.md", () => {
  const text = readFileSync(join(ROOT, "docs/lessons/review-lessons.md"), "utf8");
  const missing = PINNED_LESSONS.filter((id) => !new RegExp(`(\\*\\*${id}\\.|\\| ${id} \\|)`).test(text));
  assert.deepEqual(missing, []);
});

/** `.only`, unconditional skips and todos. A skip with a condition and a reason (a tool is absent) is allowed. */
const WEAKENED = [
  /\b(?:test|it|describe|suite)\.(?:only|skip|todo)\s*\(/,
  /\{[^}]*\b(?:only|todo)\s*:/,
  /\bskip\s*:\s*(?:true|"[^"]*"|'[^']*'|`[^`]*`)\s*[,}]/,
];

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : testFiles(p);
    return e.isFile() && e.name.endsWith(".test.ts") ? [p] : [];
  });
}

test("no engine test is focused, skipped without a condition, or left as todo", () => {
  const hits: string[] = [];
  for (const file of testFiles(join(ROOT, "engine"))) {
    if (file.endsWith("ratchet.test.ts")) continue;
    readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (WEAKENED.some((re) => re.test(line))) hits.push(`${relative(ROOT, file)}:${i + 1}`);
    });
  }
  assert.deepEqual(hits, []);
});

test("the weakened-test patterns catch what they must and allow a conditional skip", () => {
  for (const bad of ["test.only(\"x\", () => {})", "it.skip(\"x\")", "describe.todo(\"x\")", "test(\"x\", { only: true }, f)", "test(\"x\", { skip: true }, f)", "test(\"x\", { skip: \"later\" }, f)", "test(\"x\", { todo: true }, f)"]) {
    assert.ok(WEAKENED.some((re) => re.test(bad)), bad);
  }
  for (const ok of ["test(\"x\", { skip: !v.ok && \"claude is not installed\" }, f)", "if (err instanceof CliGone) t.skip(err.message);", "test(\"skip list\", f)"]) {
    assert.ok(!WEAKENED.some((re) => re.test(ok)), ok);
  }
});
