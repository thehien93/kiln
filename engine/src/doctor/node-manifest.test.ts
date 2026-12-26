import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { UNSUPPORTED_REPO } from "../run/supported-repo.ts";
import { cleanRoutes, codes, CLEAN_WORKFLOW, doctor, memorySource } from "./test-fixtures.ts";
import { localRepoSource } from "./sources.ts";
import { FINDING_CLASS } from "./types.ts";

const VERIFY = { "scripts/verify": "#!/bin/sh\nexit 0\n" };
const REPOS: Record<string, Record<string, string>> = {
  "no manifest": { ...VERIFY, "README.md": "x\n" },
  "a manifest only in a subfolder": { ...VERIFY, "pnpm-workspace.yaml": "packages: ['packages/*']\n", "packages/app/package.json": "{}\n" },
  "a Python repo": { ...VERIFY, "pyproject.toml": "[project]\nname='a'\n", "requirements.txt": "flask\n", "app.py": "x\n" },
  "an empty repo": {},
};

for (const [name, files] of Object.entries(REPOS)) {
  test(`doctor: ${name} at base is one error with a code of its own, and the message is the sentence of run and start`, async () => {
    const r = await doctor({ routes: cleanRoutes({ "ci.yml": CLEAN_WORKFLOW }, files) });
    assert.equal(r.ok, false);
    const f = r.findings.filter((x) => x.code === "repo_unsupported");
    assert.equal(f.length, 1);
    assert.equal(f[0]!.level, "error");
    assert.equal(f[0]!.message, UNSUPPORTED_REPO);
  });
}

test("doctor: a package.json at the root of the base is not reported, and the code is a config finding", async () => {
  const r = await doctor({ routes: cleanRoutes({ "ci.yml": CLEAN_WORKFLOW }, { ...VERIFY, "package.json": "{}\n", "packages/app/package.json": "{}\n" }) });
  assert.equal(codes(r).includes("repo_unsupported"), false);
  assert.equal(r.ok, true);
  assert.equal(FINDING_CLASS.repo_unsupported, "config");
});

test("doctor without a token: the local checkout is judged the same way", async () => {
  const run = async (files: Record<string, string>) => await doctor({ token: undefined, client: undefined, requireToken: false, localWorkflows: memorySource({ "ci.yml": CLEAN_WORKFLOW }), localRepo: async () => ({ source: memorySource(files), sha: undefined, note: undefined }) });
  assert.ok(codes(await run(REPOS["a Python repo"]!), "error").includes("repo_unsupported"));
  assert.equal(codes(await run({ ...VERIFY, "package.json": "{}\n" })).includes("repo_unsupported"), false);
});

test("doctor: the base commit is read, not the working copy (a package.json only in the working copy does not count)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-nodemanifest-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(dir, "README.md"), "x\n");
  git("add", "README.md");
  git("commit", "-q", "-m", "base");
  writeFileSync(join(dir, "package.json"), "{}\n");
  const local = await localRepoSource(dir, "main");
  assert.ok(local.sha !== undefined);
  assert.equal(await local.source.read("package.json"), undefined);
  git("add", "package.json");
  git("commit", "-q", "-m", "node");
  assert.notEqual(await (await localRepoSource(dir, "main")).source.read("package.json"), undefined);
});

test("doctor: a checkout that is a plain folder (no git) gives the finding for a missing manifest, not a read error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-nodemanifest-dir-"));
  writeFileSync(join(dir, "app.py"), "print(1)\n");
  const local = () => localRepoSource(dir, "main", true);
  const r = await doctor({ token: undefined, client: undefined, requireToken: false, localWorkflows: memorySource({ "ci.yml": CLEAN_WORKFLOW }), localRepo: local });
  assert.deepEqual(r.findings.filter((f) => f.code === "repo_unsupported").map((f) => f.message), [UNSUPPORTED_REPO]);
  assert.equal(codes(r).includes("guardrail_unreadable"), false);
  writeFileSync(join(dir, "package.json"), "{}\n");
  assert.equal(codes(await doctor({ token: undefined, client: undefined, requireToken: false, localWorkflows: memorySource({ "ci.yml": CLEAN_WORKFLOW }), localRepo: local })).includes("repo_unsupported"), false);
});
