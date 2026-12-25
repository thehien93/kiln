import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ContractError, loadProject } from "../contract/index.ts";
import {
  AGENT_INSTRUCTION_GLOBS, compileGlobSet, findGuardedPaths, loadGuardrailPaths, loadManifestFields, matchGuardrail,
} from "./index.ts";

const all = await loadGuardrailPaths();
const set = compileGlobSet(all);
const guarded = (p: string): boolean => matchGuardrail(set, p) !== undefined;

// Every glob of kit/guardrail-paths: paths it must guard, and paths it must not (several depths).
const CASES: Record<string, { yes: string[]; no: string[] }> = {
  "scripts/verify": { yes: ["scripts/verify", "scripts/verify/x.sh"], no: ["verify", "src/scripts/verify", "scripts/verify2", "scripts/other"] },
  "scripts/setup*": { yes: ["scripts/setup", "scripts/setup.sh", "scripts/setup-db"], no: ["scripts/xsetup", "a/scripts/setup", "setup.sh"] },
  Makefile: { yes: ["Makefile", "makefile"], no: ["sub/Makefile.bak", "Makefile.am", "docs/Makefile"] },
  GNUmakefile: { yes: ["GNUmakefile", "gnumakefile"], no: ["sub/GNUmakefile", "GNUmakefile2"] },
  makefile: { yes: ["makefile", "MAKEFILE"], no: ["a/makefile", "makefiles"] },
  ".github/**": { yes: [".github/workflows/ci.yml", ".github/CODEOWNERS", ".GitHub/x"], no: ["github/x", "src/.github/x", ".githubx/y"] },
  ".kiln/**": { yes: [".kiln/project.yaml", ".kiln/skills/execute/SKILL.md"], no: ["kiln/x", "a/.kiln/x"] },
  "**/.gitattributes": { yes: [".gitattributes", "a/.gitattributes", "a/b/c/.gitattributes"], no: [".gitattributes.bak", "a/gitattributes"] },
  "**/.npmrc": { yes: [".npmrc", "packages/a/.npmrc", "a/b/c/.npmrc"], no: [".npmrcx", "a/npmrc"] },
  "**/.pnpmfile.*": { yes: [".pnpmfile.cjs", "a/.pnpmfile.mjs"], no: [".pnpmfile", "a/pnpmfile.cjs"] },
  "pnpm-workspace.yaml": { yes: ["pnpm-workspace.yaml"], no: ["a/pnpm-workspace.yaml", "pnpm-workspace.yml"] },
  "**/.yarnrc*": { yes: [".yarnrc", ".yarnrc.yml", "a/b/.yarnrc.yml"], no: ["yarnrc", "a/.yarn"] },
  "**/.yarn/**": { yes: [".yarn/releases/y.cjs", "a/.yarn/plugins/p.js", "a/b/.yarn/x"], no: ["yarn/x", "a/.yarnx/y"] },
  "**/AGENTS*.md": { yes: ["AGENTS.md", "AGENTS.override.md", "a/AGENTS.md", "a/b/c/AGENTS.override.md", "agents.md"], no: ["AGENTS.txt", "docs/MY-AGENTS.md", "AGENT.md"] },
  "**/CLAUDE*.md": { yes: ["CLAUDE.md", "CLAUDE.local.md", "pkg/CLAUDE.md", "pkg/sub/CLAUDE.local.md", "claude.md"], no: ["CLAUDE.txt", "docs/NOT-CLAUDE.md", "CLAUD.md"] },
  "**/.claude/**": { yes: [".claude/settings.json", ".claude/skills/x/SKILL.md", "pkg/.claude/rules/r.md", "a/b/.claude/CLAUDE.md"], no: ["claude/x", ".claudex/y", "a/.claud/x"] },
  "**/.codex/**": { yes: [".codex/config.toml", "a/.codex/rules/x.rules", "a/b/.codex/skills/s/SKILL.md"], no: ["codex/x", ".codexx/y"] },
  "**/.agents/**": { yes: [".agents/skills/s/SKILL.md", "pkg/.agents/skills/t/SKILL.md"], no: ["agents/x", "a/.agentsx/y"] },
  "**/.mcp.json": { yes: [".mcp.json", "a/.mcp.json", "a/b/.mcp.json"], no: [".mcp.json5", "a/mcp.json", ".mcp"] },
  "**/jest.config.*": { yes: ["jest.config.js", "a/jest.config.ts", "a/b/jest.config.mjs"], no: ["jest.js", "a/jestconfig.js"] },
  "**/.eslintrc*": { yes: [".eslintrc", ".eslintrc.json", "a/b/.eslintrc.cjs"], no: ["eslintrc", "a/.eslint"] },
  "**/eslint.config.*": { yes: ["eslint.config.js", "a/eslint.config.mjs", "a/b/eslint.config.ts"], no: ["eslintconfig.js", "a/eslint.js"] },
  "**/tsconfig*.json": { yes: ["tsconfig.json", "tsconfig.base.json", "packages/x/tsconfig.build.json", "a/b/c/tsconfig.json"], no: ["tsconfig.txt", "a/tsconfig", "mytsconfig.json"] },
  "**/playwright.config.*": { yes: ["playwright.config.ts", "e2e/playwright.config.js"], no: ["playwright.ts", "a/playwrightconfig.ts"] },
  "packages/eslint-config/**": { yes: ["packages/eslint-config/index.js", "packages/eslint-config/a/b.js"], no: ["packages/other/index.js", "a/packages/eslint-config/x"] },
  "**/vitest.config.*": { yes: ["vitest.config.ts", "a/b/vitest.config.mts"], no: ["vitest.ts", "a/vitestconfig.ts"] },
  "**/vitest.workspace.*": { yes: ["vitest.workspace.ts", "a/vitest.workspace.json"], no: ["vitest.workspaces"] },
  "**/vite.config.*": { yes: ["vite.config.ts", "web/vite.config.js"], no: ["vite.ts", "a/vite.configs"] },
  "**/babel.config.*": { yes: ["babel.config.js", "a/babel.config.json"], no: ["babel.js"] },
  "**/.babelrc*": { yes: [".babelrc", ".babelrc.json", "a/b/.babelrc"], no: ["babelrc"] },
  "**/biome.json*": { yes: ["biome.json", "biome.jsonc", "a/biome.json"], no: ["biome.yaml"] },
  "**/.prettierrc*": { yes: [".prettierrc", ".prettierrc.yml", "a/.prettierrc.json"], no: ["prettierrc"] },
  "**/prettier.config.*": { yes: ["prettier.config.js", "a/prettier.config.mjs"], no: ["prettier.js"] },
  "**/.mocharc*": { yes: [".mocharc.json", "a/.mocharc.yml"], no: ["mocharc.json"] },
  "**/.nycrc*": { yes: [".nycrc", ".nycrc.json", "a/.nycrc"], no: ["nycrc"] },
  "**/.eslintignore": { yes: [".eslintignore", "a/b/.eslintignore"], no: [".eslintignore.bak"] },
  "**/.prettierignore": { yes: [".prettierignore", "a/.prettierignore"], no: [".prettierignorex"] },
  "**/.dependency-cruiser.*": { yes: [".dependency-cruiser.js", "a/.dependency-cruiser.cjs"], no: ["dependency-cruiser.js"] },
  "**/cypress.config.*": { yes: ["cypress.config.ts", "e2e/cypress.config.js"], no: ["cypress.json"] },
  "**/.nvmrc": { yes: [".nvmrc", "a/.nvmrc"], no: ["nvmrc"] },
  "**/.node-version": { yes: [".node-version", "a/.node-version"], no: ["node-version"] },
  "**/.tool-versions": { yes: [".tool-versions", "a/b/.tool-versions"], no: ["tool-versions"] },
  "**/phpunit.xml*": { yes: ["phpunit.xml", "phpunit.xml.dist", "a/phpunit.xml"], no: ["phpunit.php"] },
  "**/phpstan.neon*": { yes: ["phpstan.neon", "phpstan.neon.dist", "a/phpstan.neon"], no: ["phpstan.php"] },
  "**/phpstan-baseline.*": { yes: ["phpstan-baseline.neon", "a/phpstan-baseline.php"], no: ["phpstan.baseline"] },
  "**/phpcs.xml*": { yes: ["phpcs.xml", "phpcs.xml.dist", "a/phpcs.xml"], no: ["phpcs.php"] },
  "**/.phpcs.xml*": { yes: [".phpcs.xml", ".phpcs.xml.dist"], no: ["phpcs"] },
  "**/pint.json": { yes: ["pint.json", "a/pint.json"], no: ["pint.jsonx"] },
  "**/psalm.xml*": { yes: ["psalm.xml", "psalm.xml.dist", "a/psalm.xml"], no: ["psalm.php"] },
  "**/.php-cs-fixer*.php": { yes: [".php-cs-fixer.php", ".php-cs-fixer.dist.php", "a/.php-cs-fixer.php"], no: ["php-cs-fixer.php"] },
  "**/rector.php": { yes: ["rector.php", "a/rector.php"], no: ["rector.phps"] },
  "**/deptrac.*": { yes: ["deptrac.yaml", "a/deptrac.yml"], no: ["deptrac"] },
  "**/infection.json*": { yes: ["infection.json", "infection.json5", "a/infection.json"], no: ["infection.yml"] },
  "**/pytest.ini": { yes: ["pytest.ini", "a/pytest.ini"], no: ["pytest.cfg"] },
  "**/tox.ini": { yes: ["tox.ini", "a/b/tox.ini"], no: ["tox.cfg"] },
  "**/mypy.ini": { yes: ["mypy.ini", "a/mypy.ini"], no: ["mypy.cfg"] },
  "**/ruff.toml": { yes: ["ruff.toml", "a/ruff.toml"], no: ["ruff.yml"] },
  "**/.ruff.toml": { yes: [".ruff.toml", "a/.ruff.toml"], no: ["ruff.toml.bak"] },
  "**/setup.cfg": { yes: ["setup.cfg", "a/setup.cfg"], no: ["setup.py"] },
  "**/.flake8": { yes: [".flake8", "a/.flake8"], no: ["flake8"] },
  "**/next.config.*": { yes: ["next.config.js", "apps/web/next.config.mjs"], no: ["next.js", "a/nextconfig.js"] },
  "**/turbo.json": { yes: ["turbo.json", "apps/a/turbo.json"], no: ["turbo.jsonc.bak", "a/turbo.yml"] },
  "**/nx.json": { yes: ["nx.json", "a/nx.json"], no: ["nx.yml", "a/lynx.json"] },
  "**/.env.testing": { yes: [".env.testing", "a/.env.testing"], no: [".env.testing.bak", ".env.example"] },
  "**/.env.test": { yes: [".env.test", "a/b/.env.test"], no: [".env.test.local", ".env.sample"] },
  "**/phpunit.*.xml": { yes: ["phpunit.ci.xml", "a/phpunit.integration.xml"], no: ["phpunit.xml.bak", "phpunit.php"] },
  "**/psalm-baseline.xml": { yes: ["psalm-baseline.xml", "a/psalm-baseline.xml"], no: ["psalm-baseline.json"] },
  "**/ecs.php": { yes: ["ecs.php", "a/ecs.php"], no: ["ecs.phps", "secs.php"] },
  "**/phpmd.xml*": { yes: ["phpmd.xml", "phpmd.xml.dist", "a/phpmd.xml"], no: ["phpmd.php"] },
  "**/codeception.yml": { yes: ["codeception.yml", "a/codeception.yml"], no: ["codeception.yaml"] },
  "**/.php-version": { yes: [".php-version", "a/.php-version"], no: ["php-version"] },
  "**/*.mk": { yes: ["rules.mk", "a/b/c.mk", "mk/x.MK"], no: ["a.mkx", "mk", "a/.mk.bak"] },
  "**/.cargo/config": { yes: [".cargo/config", "a/.cargo/config", ".CARGO/Config"], no: [".cargo/config.bak", "cargo/config"] },
  "**/.cargo/config.toml": { yes: [".cargo/config.toml", "a/b/.cargo/config.toml"], no: [".cargo/config.yaml", "config.toml"] },
  "**/bunfig.toml": { yes: ["bunfig.toml", "a/bunfig.toml"], no: ["bunfig.json", "xbunfig.toml"] },
  "**/deno.json": { yes: ["deno.json", "a/deno.json"], no: ["deno.json5", "deno.lock"] },
  "**/deno.jsonc": { yes: ["deno.jsonc", "a/deno.jsonc"], no: ["deno.jsoncx"] },
  "**/go.work": { yes: ["go.work", "a/go.work"], no: ["go.work.sum", "go.mod"] },
  "**/Rakefile": { yes: ["Rakefile", "a/Rakefile", "rakefile"], no: ["Rakefile.bak", "lib/tasks/x.rake"] },
  "**/Rakefile.rb": { yes: ["Rakefile.rb", "a/rakefile.rb"], no: ["Rakefile.rbx"] },
  "**/noxfile.py": { yes: ["noxfile.py", "a/noxfile.py"], no: ["noxfile.pyc", "toxfile.py"] },
  "**/.rspec": { yes: [".rspec", "a/.rspec"], no: [".rspec_status", "rspec"] },
  "**/.rspec-local": { yes: [".rspec-local", "a/.rspec-local"], no: [".rspec-locals"] },
  "**/clippy.toml": { yes: ["clippy.toml", "a/clippy.toml"], no: ["clippy.yml"] },
  "**/.clippy.toml": { yes: [".clippy.toml", "a/.clippy.toml"], no: [".clippy.tom"] },
  "**/rustfmt.toml": { yes: ["rustfmt.toml", "a/Rustfmt.toml"], no: ["rustfmt.toml.bak"] },
  "**/.rustfmt.toml": { yes: [".rustfmt.toml", "a/.rustfmt.toml"], no: [".rustfmt"] },
  "**/rust-toolchain": { yes: ["rust-toolchain", "a/rust-toolchain"], no: ["rust-toolchains"] },
  "**/rust-toolchain.toml": { yes: ["rust-toolchain.toml", "a/rust-toolchain.toml"], no: ["rust-toolchain.yml"] },
  "**/.golangci.*": { yes: [".golangci.yml", ".golangci.yaml", "a/.golangci.toml", ".golangci.json"], no: ["golangci.yml", ".golangci"] },
  "**/.rubocop*.yml": { yes: [".rubocop.yml", ".rubocop_todo.yml", "a/.rubocop-rspec.yml"], no: [".rubocop.yaml.bak", "rubocop.yml"] },
  "**/.bundle/config": { yes: [".bundle/config", "a/.bundle/config"], no: [".bundle/config.bak", "bundle/config"] },
  "**/.ruby-version": { yes: [".ruby-version", "a/.ruby-version"], no: ["ruby-version"] },
  "**/.python-version": { yes: [".python-version", "a/.python-version"], no: [".python-versions"] },
  "**/justfile": { yes: ["justfile", "Justfile", "a/justfile"], no: ["justfile.bak"] },
  "**/.justfile": { yes: [".justfile", "a/.justfile"], no: [".justfiles"] },
  "**/Taskfile*.yml": { yes: ["Taskfile.yml", "Taskfile.dist.yml", "a/taskfile.yml"], no: ["Taskfile.yml.bak"] },
  "**/Taskfile*.yaml": { yes: ["Taskfile.yaml", "a/Taskfile.dist.yaml"], no: ["Taskfile.yaml.orig"] },
  "**/webpack.config.*": { yes: ["webpack.config.js", "a/webpack.config.ts"], no: ["webpack.js", "xwebpack.config.js"] },
  "**/webpack.*.config.*": { yes: ["webpack.prod.config.js", "a/webpack.dev.config.mjs"], no: ["webpack.config", "webpack.prod.js"] },
  "**/.webpackrc*": { yes: [".webpackrc", ".webpackrc.json", "a/.webpackrc"], no: ["webpackrc"] },
  "**/rollup.config.*": { yes: ["rollup.config.mjs", "a/rollup.config.ts"], no: ["rollup.js"] },
  "**/rollup.*.config.*": { yes: ["rollup.build.config.js"], no: ["rollup.build.js"] },
  "**/.rolluprc*": { yes: [".rolluprc", ".rolluprc.js"], no: ["rolluprc"] },
  "**/tsup.config.*": { yes: ["tsup.config.ts", "a/tsup.config.js"], no: ["tsup.ts"] },
  "**/.tsuprc*": { yes: [".tsuprc", ".tsuprc.json"], no: ["tsuprc"] },
  "**/esbuild.config.*": { yes: ["esbuild.config.js", "a/esbuild.config.mjs"], no: ["esbuild.js"] },
  "**/esbuild.*.config.*": { yes: ["esbuild.prod.config.js"], no: ["esbuild.prod.js"] },
  "**/.esbuildrc*": { yes: [".esbuildrc", ".esbuildrc.json"], no: ["esbuildrc"] },
  "**/.swcrc": { yes: [".swcrc", "a/.swcrc"], no: [".swcrc.bak", "swcrc"] },
  "**/swc.config.*": { yes: ["swc.config.js", "a/swc.config.ts"], no: ["swc.js"] },
  "**/ava.config.*": { yes: ["ava.config.js", "a/ava.config.cjs"], no: ["ava.js"] },
  "**/.avarc*": { yes: [".avarc", ".avarc.json"], no: ["avarc"] },
  "**/karma.conf.*": { yes: ["karma.conf.js", "a/karma.conf.ts"], no: ["karma.js"] },
  "**/karma.config.*": { yes: ["karma.config.js"], no: ["karma.js"] },
  "**/.karmarc*": { yes: [".karmarc", ".karmarc.js"], no: ["karmarc"] },
  "**/.stylelintrc*": { yes: [".stylelintrc", ".stylelintrc.json", "a/.stylelintrc.yml"], no: ["stylelintrc"] },
  "**/stylelint.config.*": { yes: ["stylelint.config.js", "a/stylelint.config.mjs"], no: ["stylelint.js"] },
  "**/.stylelintignore": { yes: [".stylelintignore", "a/.stylelintignore"], no: [".stylelintignore.bak"] },
  "**/commitlint.config.*": { yes: ["commitlint.config.js", "a/commitlint.config.ts"], no: ["commitlint.js"] },
  "**/.commitlintrc*": { yes: [".commitlintrc", ".commitlintrc.json"], no: ["commitlintrc"] },
  "**/lint-staged.config.*": { yes: ["lint-staged.config.js", "a/lint-staged.config.mjs"], no: ["lint-staged.js"] },
  "**/.lintstagedrc*": { yes: [".lintstagedrc", ".lintstagedrc.json"], no: ["lintstagedrc"] },
};

test("not guarded on purpose: test code the diff check covers, and Kiln's own kit and spec folders", () => {
  for (const p of ["jest.setup.ts", "a/jest.setup.js", "tests/bootstrap.php", "tests/Pest.php", "conftest.py", "a/conftest.py", "spec/foo.spec.ts", "kit/skills/x", "kit/settings/y"]) {
    assert.equal(guarded(p), false, p);
  }
});

test("every glob in kit/guardrail-paths has test cases, and every case is a glob in the file", () => {
  assert.deepEqual([...all].sort(), Object.keys(CASES).sort());
});

for (const [glob, { yes, no }] of Object.entries(CASES)) {
  test(`glob ${glob}`, () => {
    const single = compileGlobSet([glob]);
    for (const p of yes) assert.equal(matchGuardrail(single, p), glob, `should guard ${p}`);
    for (const p of no) assert.equal(matchGuardrail(single, p), undefined, `should not guard ${p}`);
  });
}

test("the list loads, has no duplicates and has the make files and the nested forms", () => {
  assert.equal(new Set(all).size, all.length);
  for (const g of ["Makefile", "GNUmakefile", "makefile", "scripts/verify", "scripts/setup*", ".kiln/**"]) assert.ok(all.includes(g), g);
});

test("AGENT_INSTRUCTION_GLOBS: one frozen constant, all of it inside kit/guardrail-paths", () => {
  assert.ok(Object.isFrozen(AGENT_INSTRUCTION_GLOBS));
  for (const g of AGENT_INSTRUCTION_GLOBS) assert.ok(all.includes(g), g);
});

// Spike section 6: every file a CLI loaded in the fixture (eager and lazy), and the ones that must stay out.
test("every file the spike saw Claude Code and Codex load matches AGENT_INSTRUCTION_GLOBS", () => {
  const single = compileGlobSet(AGENT_INSTRUCTION_GLOBS);
  const loaded = [
    "CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md", ".claude/rules/r.md", ".claude/skills/s/SKILL.md", ".claude/commands/c.md",
    ".claude/agents/a.md", ".claude/settings.json", ".claude/settings.local.json", ".mcp.json",
    "pkg/CLAUDE.md", "pkg/sub/CLAUDE.md", "pkg/sub/.claude/CLAUDE.md", "pkg/sub/CLAUDE.local.md", "pkg/.claude/rules/nr.md",
    "pkg/sub/.claude/rules/nrs.md", ".claude/rules/paths-sub.md", "pkg/.claude/skills/ns1/SKILL.md", "pkg/sub/.claude/skills/ss1/SKILL.md",
    "AGENTS.md", "AGENTS.override.md", "pkg/AGENTS.md", "pkg/sub/AGENTS.override.md", ".agents/skills/s/SKILL.md", "pkg/.agents/skills/s/SKILL.md",
    ".codex/skills/s/SKILL.md", ".codex/config.toml", ".codex/hooks.json",
  ];
  for (const p of loaded) assert.ok(matchGuardrail(single, p) !== undefined, p);
  for (const p of ["README.md", "docs/arch.md", "src/index.ts", "GEMINI.md", ".cursorrules", "docs/imported-by-claude-md.md"]) {
    assert.equal(matchGuardrail(single, p), undefined, p);
  }
});

test("the spec 2 example still registers with the full kit list", () => {
  const spec = readFileSync(new URL("../../../docs/specs/2026-11-30-kiln-design.md", import.meta.url), "utf8");
  const start = spec.indexOf("```yaml\n", spec.indexOf("## 2. Project Contract")) + 8;
  const p = loadProject(spec.slice(start, spec.indexOf("\n```", start)), { guardrailGlobs: [...all] });
  assert.ok((p.workspace?.writable_paths ?? []).length > 0);
});

test("a writable path inside a guarded location is still rejected at registration", () => {
  const spec = readFileSync(new URL("../../../docs/specs/2026-11-30-kiln-design.md", import.meta.url), "utf8");
  const start = spec.indexOf("```yaml\n", spec.indexOf("## 2. Project Contract")) + 8;
  const yaml = spec.slice(start, spec.indexOf("\n```", start)).replace("writable_paths: [test-results/,", "writable_paths: [.github/workflows/,");
  assert.notEqual(yaml, spec.slice(start, spec.indexOf("\n```", start)));
  assert.throws(() => loadProject(yaml, { guardrailGlobs: [...all] }), ContractError);
});

test("findGuardedPaths reports each guarded path with its glob and rejects unsafe paths", () => {
  const r = findGuardedPaths(["src/a.ts", "GNUmakefile", "pkg/CLAUDE.local.md"], all);
  assert.deepEqual(r, [{ path: "GNUmakefile", glob: "GNUmakefile" }, { path: "pkg/CLAUDE.local.md", glob: "**/CLAUDE*.md" }]);
  assert.throws(() => matchGuardrail(set, "../x"), ContractError);
  assert.throws(() => matchGuardrail(set, "/etc/passwd"), ContractError);
  assert.throws(() => compileGlobSet(["!x"]), ContractError);
});

test("manifest-fields loads, takes dependencies and resolution fields, and leaves scripts to base", async () => {
  const f = await loadManifestFields();
  const pkg = f["package.json"] ?? [];
  for (const k of ["dependencies", "devDependencies", "workspaces", "name", "version", "type", "main", "exports", "imports"]) assert.ok(pkg.includes(k), k);
  for (const k of ["scripts", "jest", "eslintConfig", "engines", "packageManager", "pnpm", "pnpm.patchedDependencies", "pnpm.onlyBuiltDependencies"]) assert.ok(!pkg.includes(k), k);
  for (const k of ["packages", "catalog", "catalogs", "overrides", "ignoredOptionalDependencies", "packageExtensions"]) assert.ok((f["pnpm-workspace.yaml"] ?? []).includes(k), k);
  for (const k of ["pnpm.overrides", "pnpm.packageExtensions", "pnpm.ignoredOptionalDependencies", "pnpm.peerDependencyRules"]) assert.ok(pkg.includes(k), k);
  const composer = f["composer.json"] ?? [];
  for (const k of ["name", "type", "require", "require-dev", "conflict", "replace", "provide", "minimum-stability", "prefer-stable", "repositories", "autoload", "autoload-dev"]) assert.ok(composer.includes(k), k);
  for (const k of ["scripts", "config", "extra"]) assert.ok(!composer.includes(k), k);
});
