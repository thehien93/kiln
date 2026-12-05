import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadProject } from "../../src/contract/index.ts";
import { lintDocs } from "../../../kit/templates/.kiln/lib/docs-lint.mjs";
import { parseAllow, scanTree } from "../../../kit/templates/.kiln/lib/secret-scan.mjs";
import type { Project } from "./helpers.ts";
import { TEMPLATES, cleanEnv, installKit } from "./helpers.ts";

function make(p: Project, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync("make", ["-C", p.root, ...args], { env: { ...cleanEnv(p), ...env }, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stderr: r.stderr };
}

function withProject(fn: (p: Project) => void): () => void {
  return () => {
    const p = installKit();
    try {
      fn(p);
    } finally {
      p.cleanup();
    }
  };
}

const logOf = (p: Project): string => join(p.root, "..", "make log.txt");
const append = (p: Project, word: string): string => `echo ${word} >> '${logOf(p)}'`;

test("project.yaml passes the W1-02 contract and its writable_paths avoid the guardrail files", () => {
  const project = loadProject(readFileSync(join(TEMPLATES, ".kiln", "project.yaml"), "utf8"), {
    guardrailGlobs: ["scripts/verify", "scripts/setup*", "Makefile", ".kiln/**", "AGENTS*.md"],
  });
  assert.equal(project.commands.verify, "scripts/verify");
});

test("the templates themselves pass docs-lint and the secret scan", () => {
  assert.deepEqual(lintDocs(TEMPLATES), []);
  const allow = parseAllow(readFileSync(join(TEMPLATES, ".kiln", "secret-allow.json"), "utf8"));
  assert.equal(scanTree(TEMPLATES, { allow }).findings.length, 0);
});

test("scripts/verify is executable and the kit has the files spec 2.1 requires for week 1", () => {
  assert.ok(statSync(join(TEMPLATES, "scripts", "verify")).mode & 0o111);
  for (const f of ["AGENTS.md", "CLAUDE.md", "ARCHITECTURE.md", "Makefile", "docs/index.md", "docs/runbooks/testing.md", ".kiln/project.yaml"]) {
    assert.ok(existsSync(join(TEMPLATES, f)), f);
  }
  assert.equal(readFileSync(join(TEMPLATES, "CLAUDE.md"), "utf8").trim(), "@AGENTS.md");
});

test("make setup runs setup-install then setup-generate, also under -j", withProject((p) => {
  for (const jobs of [[], ["-j4"]]) {
    const r = make(p, [...jobs, "setup", `INSTALL_CMD=${append(p, "install")}`, `GENERATE_CMD=${append(p, "generate")}`]);
    assert.equal(r.code, 0, r.out);
  }
  assert.deepEqual(readFileSync(logOf(p), "utf8").trim().split("\n"), ["install", "generate", "install", "generate"]);
}));

test("make setup stops when setup-install fails", withProject((p) => {
  const r = make(p, ["setup", "INSTALL_CMD=exit 4", `GENERATE_CMD=${append(p, "generate")}`]);
  assert.notEqual(r.code, 0);
  assert.equal(existsSync(logOf(p)), false, "setup-generate ran after setup-install failed");
}));

test("every target fails with a clear message until it is configured", withProject((p) => {
  for (const [target, variable] of [
    ["setup-install", "INSTALL_CMD"], ["setup-generate", "GENERATE_CMD"], ["start", "START_CMD"],
    ["healthcheck", "HEALTHCHECK_CMD"], ["stop", "STOP_CMD"], ["test", "TEST_CMD"],
  ] as const) {
    const r = make(p, [target]);
    assert.notEqual(r.code, 0, target);
    assert.match(r.stderr, new RegExp(`make ${target} is not configured: set ${variable} in the Makefile`));
  }
  assert.notEqual(make(p, ["setup"]).code, 0, "setup with placeholders must fail");
}));

test("configured targets run their command with PORT and DATABASE_URL from the environment", withProject((p) => {
  const dump = `echo "$$PORT $$DATABASE_URL" >> '${logOf(p)}'`;
  for (const [target, variable] of [["start", "START_CMD"], ["healthcheck", "HEALTHCHECK_CMD"], ["stop", "STOP_CMD"], ["test", "TEST_CMD"]] as const) {
    assert.equal(make(p, [target, `${variable}=${dump}`], { PORT: "3010", DATABASE_URL: "postgres://x/y" }).code, 0, target);
  }
  assert.deepEqual(new Set(readFileSync(logOf(p), "utf8").trim().split("\n")), new Set(["3010 postgres://x/y"]));
}));

test("make verify runs scripts/verify", withProject((p) => {
  const r = make(p, ["verify"]);
  assert.notEqual(r.code, 0, "the unconfigured template must not verify");
  assert.ok(existsSync(join(p.evidence, "verify.json")));
}));

test("the Makefile avoids GNU Make 4 features so that 3.81 works", () => {
  const text = readFileSync(join(TEMPLATES, "Makefile"), "utf8").replace(/^#.*$/gm, "");
  for (const bad of [".ONESHELL", ".RECIPEPREFIX", "$(file", "::=", "!=", "$(let", "$(intcmp", "--output-sync", "grouped"]) {
    assert.equal(text.includes(bad), false, `uses ${bad}`);
  }
});
