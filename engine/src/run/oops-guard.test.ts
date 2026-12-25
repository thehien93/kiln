import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { runGit } from "../git/index.ts";
import { cleanup, commitFiles, entry, initBare, tmp } from "../git/test-helpers.ts";
import type { Files } from "../git/test-helpers.ts";
import { KIT } from "./test-kit.ts";
import { checkOopsDiff, oopsGuardrails, OOPS_MAX_PATHS, OOPS_VERSION } from "./oops-guard.ts";

let dir = "";
let git = "";
let guard: Awaited<ReturnType<typeof oopsGuardrails>>;
const GUARDED = ["Makefile", ".npmrc", "pnpm-workspace.yaml", ".github/workflows/ci.yml", "eslint.config.js", "tsconfig.json", "AGENTS.md", ".claude/settings.json", "scripts/setup.sh"];
const pkg = (o: Record<string, unknown> = {}): string => `${JSON.stringify({ name: "x", version: "1.0.0", scripts: { test: "node --test" }, dependencies: { left: "^1.0.0" }, devDependencies: { right: "2.0.0" }, ...o }, null, 2)}\n`;
const BASE: Files = { "package.json": pkg(), "pnpm-lock.yaml": "lockfileVersion: 9\npackages:\n  left@1.0.0: {}\n", "src/a.ts": "a\n", "scripts/verify": "#!/bin/sh\n", ".kiln/project.yaml": "x\n", "sub/package.json": pkg(),
  ...Object.fromEntries(GUARDED.map((p) => [p, "old\n"])), "packages/eslint-config/package.json": pkg() };
let baseSha = "";
/** `a/b` keys become nested trees (git mktree takes one level at a time). */
function nest(files: Files): Files {
  const root: Files = {};
  for (const [path, v] of Object.entries(files)) {
    const parts = path.split("/");
    let at = root;
    for (const part of parts.slice(0, -1)) at = (at[part] ??= {}) as Files;
    at[parts.at(-1)!] = v as Files[string];
  }
  return root;
}
const put = async (files: Files, o: { parent?: string } = {}): Promise<string> => await commitFiles(git, nest(files), o);

before(async () => {
  dir = await tmp();
  git = await initBare(`${dir}/g.git`);
  baseSha = await put(BASE);
  guard = await oopsGuardrails(git, baseSha, KIT);
});
after(async () => { await cleanup(dir); });

const verdict = async (files: Files) => await checkOopsDiff({ gitDir: git, assignedSha: baseSha, head: await put({ ...BASE, ...files }, { parent: baseSha }), guard });
const refused = async (files: Files, why: RegExp, label: string): Promise<void> => {
  const v = await verdict(files);
  assert.equal(v.ok, false, `${label}: must be refused`);
  assert.match((v as { why: string }).why, why, label);
};

test("a bump of a declared dependency and a change of the lockfile are allowed", async () => {
  const v = await verdict({ "package.json": pkg({ dependencies: { left: "^1.0.1" } }), "pnpm-lock.yaml": "lockfileVersion: 9\npackages:\n  left@1.0.1: {}\n" });
  assert.deepEqual(v, { ok: true, paths: ["package.json", "pnpm-lock.yaml"] });
});

test("a nested manifest is allowed with the same rule", async () => {
  assert.equal((await verdict({ "sub/package.json": pkg({ devDependencies: { right: "~2.0.1" } }) })).ok, true);
});

test("a change of nothing is refused: nothing was repaired", async () => {
  await refused({}, /changed nothing/, "empty");
});

test("every guardrail file of the kit and of the project is refused, whatever its content", async () => {
  await Promise.all([...GUARDED, "scripts/verify", ".kiln/project.yaml", "packages/eslint-config/package.json"].map(async (path) => {
    await refused({ [path]: path.endsWith("package.json") ? pkg({ dependencies: { left: "^1.0.1" } }) : "changed\n" }, /guardrail file|CI file/, path);
  }));
});

test("a project guardrail read at BASE (.kiln/guardrail-paths) keeps a manifest inside it out", async () => {
  const withList = await put({ ...BASE, ".kiln/guardrail-paths": "sub/**\n" });
  const g = await oopsGuardrails(git, withList, KIT);
  const head = await put({ ...BASE, ".kiln/guardrail-paths": "sub/**\n", "sub/package.json": pkg({ dependencies: { left: "^1.0.1" } }) }, { parent: withList });
  const v = await checkOopsDiff({ gitDir: git, assignedSha: withList, head, guard: g });
  assert.deepEqual([v.ok, (v as { why?: string }).why?.includes("guardrail file")], [false, true]);
});

test("a source file, a deletion, a new file and a mode change are refused (an allowlist, not a list of bad names)", async () => {
  await refused({ "src/a.ts": "b\n" }, /not a lockfile or a manifest/, "source");
  await refused({ "src/new.ts": "b\n" }, /only an edit/, "added");
  await refused({ "pnpm-lock.yaml": entry("100755", BASE["pnpm-lock.yaml"] as string) }, /only an edit/, "mode");
  await refused({ "pnpm-lock.yaml": entry("120000", "../x") }, /only an edit/, "symlink");
  const { "sub/package.json": _sub, ...noSub } = BASE;
  const gl = await checkOopsDiff({ gitDir: git, assignedSha: baseSha, head: await put({ ...noSub, sub: entry("160000", baseSha) }, { parent: baseSha }), guard });
  assert.equal(gl.ok, false, "a gitlink in place of a directory");
});

test("a deleted file is refused", async () => {
  const { "pnpm-lock.yaml": _gone, ...rest } = BASE;
  const head = await put(rest, { parent: baseSha });
  const v = await checkOopsDiff({ gitDir: git, assignedSha: baseSha, head, guard });
  assert.deepEqual([v.ok, (v as { why?: string }).why?.includes("only an edit")], [false, true]);
});

test("a manifest field other than a dependency version is refused", async () => {
  await refused({ "package.json": pkg({ scripts: { test: "true" } }) }, /field "scripts"/, "scripts");
  await refused({ "package.json": pkg({ name: "y" }) }, /field "name"/, "name");
  await refused({ "package.json": pkg({ pnpm: { overrides: {} } }) }, /top-level field/, "new field");
  await refused({ "package.json": pkg({ peerDependencies: { z: "1.0.0" } }) }, /top-level field/, "peer");
});

test("a dependency that is added or removed, or set to a non-registry specifier, is refused", async () => {
  await refused({ "package.json": pkg({ dependencies: { left: "^1.0.0", extra: "1.0.0" } }) }, /adds or removes a name/, "added name");
  await refused({ "package.json": pkg({ dependencies: {} }) }, /adds or removes a name/, "removed name");
  await Promise.all(["file:../evil", "link:../evil", "git+https://x/y.git", "github:a/b", "https://x/y.tgz", "workspace:*", "npm:other@1", "latest", "^1.0.0 || file:x", "*", ""].map(async (spec) => {
    await refused({ "package.json": pkg({ dependencies: { left: spec } }) }, /not a registry version/, `spec ${spec}`);
  }));
});

test("a manifest with a duplicate key, invalid JSON or a BOM-less non-UTF-8 byte is refused", async () => {
  await refused({ "package.json": '{"name":"x","name":"y","dependencies":{"left":"^1.0.0"},"devDependencies":{"right":"2.0.0"},"version":"1.0.0","scripts":{"test":"node --test"}}\n' }, /plain JSON/, "duplicate");
  await refused({ "package.json": "{" }, /plain JSON/, "invalid");
  await refused({ "package.json": Buffer.from([0x7b, 0xff, 0x7d]) }, /plain JSON/, "bytes");
});

test("a lockfile that gains a pointer to a file, a link, git or plain http is refused; one that already had it is not", async () => {
  await Promise.all(["  left: file:../evil", "  left: link:../evil", "  resolution: {tarball: http://x/y.tgz}", "  resolution: {repo: git+ssh://x/y}", "  left: github:a/b"].map(async (line) => {
    await refused({ "pnpm-lock.yaml": `${BASE["pnpm-lock.yaml"] as string}${line}\n` }, /lockfile gains/, line);
  }));
  const old = await put({ ...BASE, "pnpm-lock.yaml": "a: file:../local\n" });
  const head = await put({ ...BASE, "pnpm-lock.yaml": "a: file:../local\nb: 1\n" }, { parent: old });
  assert.equal((await checkOopsDiff({ gitDir: git, assignedSha: old, head, guard })).ok, true);
});

test("more than the allowed number of files is refused", async () => {
  const many: Files = {};
  for (let i = 0; i <= OOPS_MAX_PATHS; i++) many[`p${i}/package.json`] = pkg();
  const a = await put({ ...BASE, ...many }, { parent: baseSha });
  const changed: Files = {};
  for (let i = 0; i <= OOPS_MAX_PATHS; i++) changed[`p${i}/package.json`] = pkg({ dependencies: { left: "^1.0.1" } });
  const b = await put({ ...BASE, ...changed }, { parent: a });
  const v = await checkOopsDiff({ gitDir: git, assignedSha: a, head: b, guard });
  assert.deepEqual([v.ok, (v as { why?: string }).why?.includes("more than")], [false, true]);
});

test("a path with a quote, a newline or a unicode trick is judged by its real name", async () => {
  await refused({ 'we"ird\npackage.json': pkg() }, /only an edit/, "new weird name");
  await refused({ "scripts/verify\u202e": "x\n" }, /only an edit/, "bidi name (a new file)");
});

test("the version pattern is one registry version or range and nothing else", () => {
  for (const ok of ["1", "1.2", "1.2.3", "^1.2.3", "~1.2.3", "1.2.3-beta.1"]) assert.equal(OOPS_VERSION.test(ok), true, ok);
  for (const bad of ["1.2.3 ", " 1.2.3", "1.2.3\n", ">=1.0.0", "1.x", "*", "x", "1.2.3.4", "^^1.0.0", "1.2.3+build", "1.0.0 - 2.0.0"]) assert.equal(OOPS_VERSION.test(bad), false, JSON.stringify(bad));
});

test("the diff is the real one between the commits: a commit on top of an unrelated parent still compares assigned to head", async () => {
  const mid = await put({ ...BASE, "src/a.ts": "mid\n" }, { parent: baseSha });
  const head = await put({ ...BASE, "src/a.ts": "mid\n", "package.json": pkg({ dependencies: { left: "^1.0.1" } }) }, { parent: mid });
  assert.equal((await checkOopsDiff({ gitDir: git, assignedSha: baseSha, head, guard })).ok, false, "base..head holds the source edit");
  assert.equal((await checkOopsDiff({ gitDir: git, assignedSha: mid, head, guard })).ok, true, "mid..head holds only the manifest");
  await runGit(["cat-file", "-e", head], { gitDir: git });
});
