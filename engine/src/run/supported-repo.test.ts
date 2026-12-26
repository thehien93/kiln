import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "../cli/commands.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import type { FixtureFiles } from "../verify/test-fixture.ts";
import { UNSUPPORTED_REPO } from "./supported-repo.ts";

const PROJECT = `kiln: 1
id: krun
repo: { path: /x, base_branch: main }
commands: { setup_install: make -f Makefile setup-install, setup_generate: make -f Makefile setup-generate, start: make start, healthcheck: make health, verify: scripts/verify }
workspace: { ports: { app: 3000 } }
agents: { implement: { runtime: claude, model: claude-opus-4-5 }, evaluate: { runtime: claude, model: claude-sonnet-4-5 } }
`;

/** What is at the base of each repo: the fixture's `package.json` is removed (null) and the repo is what is left. */
const REPOS: Record<string, FixtureFiles> = {
  "no manifest": { "package.json": null },
  "a manifest only in a subfolder": { "package.json": null, "pnpm-workspace.yaml": "packages: ['packages/*']\n", "packages/app/package.json": "{}\n" },
  "a Python repo": { "package.json": null, "pyproject.toml": "[project]\nname='a'\n", "app.py": "print(1)\n" },
};

for (const [name, files] of Object.entries(REPOS)) {
  test(`kiln run refuses ${name} at base with the sentence of doctor and start, before any agent or container`, async () => {
    const fixture = await buildFixture({ ".kiln/project.yaml": PROJECT, ...files });
    try {
      const dir = mkdtempSync(join(tmpdir(), "kiln-unsupported-"));
      const taskFile = join(dir, "task.yaml");
      writeFileSync(taskFile, `task_id: "krun#1"\ntype: feature\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A\nverification:\n  required: [V1]\nreadiness: ready\n`);
      const err: string[] = [];
      const code = await runCli(["run", taskFile, "--repo", fixture.project.engineGit, "--home", join(dir, "home")], { stdout: () => undefined, stderr: (s) => void err.push(s) }, { env: { ANTHROPIC_API_KEY: "k-0123456789" }, cwd: dir, clock: () => new Date() });
      assert.equal(code, 1);
      assert.equal(err.join(""), `kiln run: ${UNSUPPORTED_REPO}\n`);
      assert.equal(existsSync(join(dir, "home", "kiln.sqlite")), false);
    } finally {
      await fixture.cleanup();
    }
  });
}
