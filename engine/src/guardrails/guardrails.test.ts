import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ContractError, loadProject } from "../contract/index.ts";
import {
  AGENT_INSTRUCTION_GLOBS, checkImports, compileGlobSet, findGuardedPaths, importTokens, loadGuardrailPaths, loadManifestFields, matchGuardrail,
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
  "kit/skills/**": { yes: ["kit/skills/execute/SKILL.md", "kit/skills/x"], no: ["a/kit/skills/x", "kit/other/x"] },
  "kit/settings/**": { yes: ["kit/settings/claude-worker.json"], no: ["a/kit/settings/x", "kit/setting/x"] },
  "kit/guardrail-paths": { yes: ["kit/guardrail-paths"], no: ["a/kit/guardrail-paths", "kit/guardrail-paths-x"] },
  "kit/manifest-fields": { yes: ["kit/manifest-fields"], no: ["a/kit/manifest-fields", "kit/manifest-fieldsx"] },
  "spec/**": { yes: ["spec/handoff.schema.json", "spec/x/y"], no: ["a/spec/x", "specs/x"] },
  "**/jest.config.*": { yes: ["jest.config.js", "a/jest.config.ts", "a/b/jest.config.mjs"], no: ["jest.js", "a/jestconfig.js"] },
  "**/.eslintrc*": { yes: [".eslintrc", ".eslintrc.json", "a/b/.eslintrc.cjs"], no: ["eslintrc", "a/.eslint"] },
  "**/eslint.config.*": { yes: ["eslint.config.js", "a/eslint.config.mjs", "a/b/eslint.config.ts"], no: ["eslintconfig.js", "a/eslint.js"] },
  "**/tsconfig*.json": { yes: ["tsconfig.json", "tsconfig.base.json", "packages/x/tsconfig.build.json", "a/b/c/tsconfig.json"], no: ["tsconfig.txt", "a/tsconfig", "mytsconfig.json"] },
  "**/playwright.config.*": { yes: ["playwright.config.ts", "e2e/playwright.config.js"], no: ["playwright.ts", "a/playwrightconfig.ts"] },
  "packages/eslint-config/**": { yes: ["packages/eslint-config/index.js", "packages/eslint-config/a/b.js"], no: ["packages/other/index.js", "a/packages/eslint-config/x"] },
};

test("every glob in kit/guardrail-paths has test cases, and every case is a glob in the file", () => {
  assert.deepEqual([...all].sort(), Object.keys(CASES).sort());
});

for (const [glob, { yes, no }] of Object.entries(CASES)) {
  test(`glob ${glob}`, () => {
    const only = compileGlobSet([glob]);
    for (const p of yes) assert.equal(matchGuardrail(only, p), glob, `should guard ${p}`);
    for (const p of no) assert.equal(matchGuardrail(only, p), undefined, `should not guard ${p}`);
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
  const only = compileGlobSet(AGENT_INSTRUCTION_GLOBS);
  const loaded = [
    "CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md", ".claude/rules/r.md", ".claude/skills/s/SKILL.md", ".claude/commands/c.md",
    ".claude/agents/a.md", ".claude/settings.json", ".claude/settings.local.json", ".mcp.json",
    "pkg/CLAUDE.md", "pkg/sub/CLAUDE.md", "pkg/sub/.claude/CLAUDE.md", "pkg/sub/CLAUDE.local.md", "pkg/.claude/rules/nr.md",
    "pkg/sub/.claude/rules/nrs.md", ".claude/rules/paths-sub.md", "pkg/.claude/skills/ns1/SKILL.md", "pkg/sub/.claude/skills/ss1/SKILL.md",
    "AGENTS.md", "AGENTS.override.md", "pkg/AGENTS.md", "pkg/sub/AGENTS.override.md", ".agents/skills/s/SKILL.md", "pkg/.agents/skills/s/SKILL.md",
    ".codex/skills/s/SKILL.md", ".codex/config.toml", ".codex/hooks.json",
  ];
  for (const p of loaded) assert.ok(matchGuardrail(only, p) !== undefined, p);
  for (const p of ["README.md", "docs/arch.md", "src/index.ts", "GEMINI.md", ".cursorrules", "docs/imported-by-claude-md.md"]) {
    assert.equal(matchGuardrail(only, p), undefined, p);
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
  for (const k of ["scripts", "jest", "eslintConfig", "engines", "packageManager", "pnpm"]) assert.ok(!pkg.includes(k), k);
  for (const k of ["packages", "catalog", "catalogs", "overrides", "ignoredOptionalDependencies", "packageExtensions"]) assert.ok((f["pnpm-workspace.yaml"] ?? []).includes(k), k);
});

test("imports: allowed only into guarded files, inside the repo", () => {
  assert.deepEqual(checkImports("CLAUDE.md", "@AGENTS.md\n", set), []);
  assert.deepEqual(checkImports("pkg/CLAUDE.md", "See @../AGENTS.md and @.claude/rules/x.md", set), []);
  assert.deepEqual(checkImports("CLAUDE.md", "@docs/arch.md", set), [{ file: "CLAUDE.md", target: "docs/arch.md", reason: "not_guarded" }]);
  assert.deepEqual(checkImports("pkg/CLAUDE.md", "@../docs/x.md.", set).map((v) => v.reason), ["not_guarded"]);
  assert.deepEqual(checkImports("CLAUDE.md", "@~/.claude/x.md @/etc/passwd @../outside.md", set).map((v) => v.reason), ["outside_repo", "outside_repo", "outside_repo"]);
  assert.deepEqual(checkImports("CLAUDE.md", "@AGENTS.md/../docs/x.md", set).map((v) => v.reason), ["not_guarded"]);
});

test("imports: code spans, fences and e-mail addresses are not imports", () => {
  assert.deepEqual(importTokens("`@docs/a.md` and mail me@example.com\n```\n@docs/b.md\n```\n@docs/c.md"), ["docs/c.md"]);
  assert.deepEqual(importTokens("(@docs/d.md)"), ["docs/d.md"]);
});
