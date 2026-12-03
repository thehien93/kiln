import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { cleanup, commitFiles, entry, initBare, tmp } from "../git/test-helpers.ts";
import { runGit } from "../git/index.ts";
import { assertNoCiChange, ciPathsTouched, MAX_RANGE_COMMITS } from "./ci-guard.ts";
import { isCiPath } from "./ci-paths.ts";
import { PublishError } from "./errors.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const TREE = { "README.md": "hi", src: { "a.ts": "1" } };

async function repo(): Promise<{ git: string; base: string }> {
  const root = await tmp();
  dirs.push(root);
  const git = await initBare(join(root, "engine.git"));
  const base = await commitFiles(git, TREE, { branch: "main" });
  return { git, base };
}

async function blockedPaths(git: string, base: string, head: string): Promise<string[]> {
  try {
    await assertNoCiChange(git, base, head);
  } catch (e) {
    assert.ok(e instanceof PublishError);
    assert.equal(e.code, "CI_PATH_BLOCKED");
    return e.details["paths"] as string[];
  }
  return [];
}

describe("isCiPath", () => {
  const blocked = [
    ".github/workflows/ci.yml", ".github/workflows", ".github/actions/setup/action.yml", ".github",
    ".GitHub/Workflows/CI.yml", ".GITHUB/ACTIONS/x/action.yml",
    ".gitlab-ci.yml", ".GitLab-CI.yaml", "sub/.gitlab-ci.yml", ".gitlab/ci/build.yml",
    ".circleci/config.yml", ".CircleCI/config.yml",
    "azure-pipelines.yml", "Azure-Pipelines-ci.yaml", ".azure-pipelines/build.yml", ".azuredevops/pr.yml",
    "Jenkinsfile", "ci/JENKINSFILE", "Jenkinsfile.release", ".jenkins/x.groovy",
    ".travis.yml", ".TRAVIS.YAML", ".buildkite/pipeline.yml", "buildkite.yml",
    "bitbucket-pipelines.yml", ".drone.yml", ".drone.yaml", ".drone.star", ".drone.jsonnet",
    "．github/workflows/x.yml",
  ];
  for (const p of blocked) test(`blocks ${JSON.stringify(p)}`, () => assert.equal(isCiPath(p), true));

  const allowed = [
    "README.md", "src/a.ts", ".github/CODEOWNERS", ".github/ISSUE_TEMPLATE/bug.md", ".github/dependabot.yml",
    "docs/github/workflows.md", "my.github/workflows/x", "Jenkinsfiles/readme", "src/jenkinsfile-notes.md",
    ".githubx/workflows/a.yml", ".circleci-notes.md", "drone.yml.md",
  ];
  for (const p of allowed) test(`allows ${JSON.stringify(p)}`, () => assert.equal(isCiPath(p), false));
});

describe("assertNoCiChange", () => {
  test("a clean change passes", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { "README.md": "hi", src: { "a.ts": "2" } }, { parent: base });
    await assertNoCiChange(git, base, head);
  });

  test("an empty range passes", async () => {
    const { git, base } = await repo();
    await assertNoCiChange(git, base, base);
  });

  test("a workflow in the final diff is blocked", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...TREE, ".github": { workflows: { "x.yml": "on: push" } } }, { parent: base });
    assert.deepEqual(await blockedPaths(git, base, head), [".github/workflows/x.yml"]);
  });

  test("a commit that adds a workflow and a later one that removes it is blocked", async () => {
    const { git, base } = await repo();
    const c1 = await commitFiles(git, { ...TREE, ".github": { workflows: { "x.yml": "on: push" } } }, { parent: base });
    const head = await commitFiles(git, TREE, { parent: c1, date: "2026-01-02T00:00:00Z" });
    const finalDiff = await runGit(["diff", "--name-only", base, head], { gitDir: git });
    assert.equal(finalDiff.stdout.toString(), "", "the final diff must be empty for this test to mean anything");
    assert.deepEqual(await blockedPaths(git, base, head), [".github/workflows/x.yml"]);
  });

  test("an evil merge whose diff against the first parent shows no CI file is blocked", async () => {
    const { git, base } = await repo();
    const side = await commitFiles(git, { ...TREE, ".circleci": { "config.yml": "v: 2" } }, { parent: base });
    const main2 = await commitFiles(git, { ...TREE, extra: "1" }, { parent: base, date: "2026-01-02T00:00:00Z" });
    const tree = (await runGit(["rev-parse", `${main2}^{tree}`], { gitDir: git })).stdout.toString().trim();
    const merge = (await runGit(
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit-tree", tree, "-p", main2, "-p", side, "-m", "m"],
      { gitDir: git },
    )).stdout.toString().trim();
    const hits = await ciPathsTouched(git, base, merge);
    assert.ok(hits.includes(".circleci/config.yml"), `got ${hits.join(",")}`);
  });

  test("a symlink put in place of .github is blocked", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...TREE, ".github": entry("120000", "docs") }, { parent: base });
    assert.deepEqual(await blockedPaths(git, base, head), [".github"]);
  });

  test("case variants are blocked", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...TREE, ".GITHUB": { WORKFLOWS: { "X.YML": "x" } } }, { parent: base });
    assert.deepEqual(await blockedPaths(git, base, head), [".GITHUB/WORKFLOWS/X.YML"]);
  });

  test("a mode-only change to a CI file is blocked", async () => {
    const root = await tmp();
    dirs.push(root);
    const git = await initBare(join(root, "engine.git"));
    const base = await commitFiles(git, { ".gitlab-ci.yml": "a: 1" }, { branch: "main" });
    const head = await commitFiles(git, { ".gitlab-ci.yml": entry("100755", "a: 1") }, { parent: base });
    assert.deepEqual(await blockedPaths(git, base, head), [".gitlab-ci.yml"]);
  });

  test("a path name with control characters is not echoed raw", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...TREE, Jenkinsfile: "x", ".circleci": { "a\nb": "x" } }, { parent: base });
    const paths = await blockedPaths(git, base, head);
    assert.equal(paths.length, 2);
    for (const p of paths) assert.equal(/[\n\r\0]/.test(p), false);
  });

  test("a range over the commit cap fails closed", async () => {
    const { git, base } = await repo();
    const lines: string[] = [];
    for (let i = 0; i <= MAX_RANGE_COMMITS; i++) {
      lines.push("commit refs/heads/chain", `committer t <t@example.com> ${1_700_000_000 + i} +0000`, "data 1", "c");
      if (i === 0) lines.push(`from ${base}`);
      lines.push("M 100644 inline f.txt", `data ${String(i).length}`, String(i), "");
    }
    await runGit(["fast-import", "--quiet"], { gitDir: git, input: `${lines.join("\n")}\n` });
    const head = (await runGit(["rev-parse", "refs/heads/chain"], { gitDir: git })).stdout.toString().trim();
    await assert.rejects(assertNoCiChange(git, base, head), (e: unknown) => e instanceof PublishError && e.code === "RANGE_TOO_LARGE");
  });
});
