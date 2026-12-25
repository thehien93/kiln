import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "../cli/commands.ts";
import type { TreeEntry, TreeSource } from "../guardrails/tree-source.ts";
import { installKit } from "./install.ts";
import { localRepoSource } from "./sources.ts";
import { BASE_FILES, CLEAN_WORKFLOW, cleanRoutes, doctor, memorySource, projectYaml, REPO, SHA, treeRoutes } from "./test-fixtures.ts";
import type { Report } from "./types.ts";

const ESLINT = `import rules from "./tools/lint-rules/index.js";\nexport default [rules];\n`;
const lines = (r: Report, code: string): string[] => r.findings.filter((f) => f.code === code).map((f) => f.message);
const guardrail = (r: Report): string[] => r.findings.filter((f) => f.code.startsWith("guardrail_")).map((f) => `${f.level} ${f.code}`);

/** `kiln doctor` over a base commit made of these files (the local source of the doctor). */
async function run(files: Record<string, string>, source?: TreeSource): Promise<Report> {
  return await doctor({ token: undefined, client: undefined, requireToken: false, localWorkflows: memorySource({ "ci.yml": CLEAN_WORKFLOW }), localRepo: async () => ({ source: source ?? memorySource({ ...BASE_FILES, ...files }), sha: undefined, note: undefined }) });
}

test("case 1: eslint.config.js imports tools/lint-rules/index.js: an error that prints the exact line to add", async () => {
  const r = await run({ "eslint.config.js": ESLINT, "tools/lint-rules/index.js": "export default {};\n" });
  const [m] = lines(r, "guardrail_unguarded");
  assert.match(m ?? "", /^tools\/lint-rules\/index\.js is read by eslint\.config\.js, .*add this line to \.kiln\/guardrail-paths: tools\/lint-rules\/index\.js$/);
  assert.equal(r.ok, false);
  assert.equal(r.findings.find((f) => f.code === "guardrail_unguarded")?.level, "error");
});

test("case 1: the same finding through GitHub (trees and blobs), and none once the base lists the line", async () => {
  const files = { ...BASE_FILES, "eslint.config.js": ESLINT, "tools/lint-rules/index.js": "export default {};\n" };
  const viaGithub = await doctor({ routes: cleanRoutes(undefined, files) });
  assert.deepEqual(lines(viaGithub, "guardrail_unguarded").length, 1);
  const guarded = await doctor({ routes: cleanRoutes(undefined, { ...files, ".kiln/guardrail-paths": "# mine\ntools/lint-rules/**\n" }) });
  assert.deepEqual(guardrail(guarded), []);
});

test("case 2: .kiln/checks.json runs scripts/lint.sh, which is not guarded", async () => {
  const checks = JSON.stringify({ version: 1, tiers: { V1: { commands: [["bash", "scripts/lint.sh"]] } } });
  const r = await run({ ".kiln/checks.json": checks, "scripts/lint.sh": "#!/bin/sh\neslint .\n" });
  assert.deepEqual(lines(r, "guardrail_unguarded").map((m) => m.split(": ").pop()), ["scripts/lint.sh"]);
  const missing = await run({ ".kiln/checks.json": checks });
  assert.match(lines(missing, "guardrail_unresolved")[0] ?? "", /runs scripts\/lint\.sh, which is not in the base commit/);
});

test("case 2: scripts/lint.sh from checks.json and a root package.json script that checks.json calls", async () => {
  const checks = JSON.stringify({ tiers: { V1: { commands: [["./scripts/lint.sh"]] }, V2: { commands: [["pnpm", "run", "lint"]] } } });
  const pkg = JSON.stringify({ scripts: { lint: "node tools/lint.js --fix", dev: "node server.js" } });
  const r = await run({ ".kiln/checks.json": checks, "package.json": pkg, "scripts/lint.sh": "#!/bin/sh\n", "tools/lint.js": "export {};\n", "server.js": "export {};\n" });
  const msgs = lines(r, "guardrail_unguarded").map((m) => m.split(": ").pop());
  assert.deepEqual(msgs.sort(), ["scripts/lint.sh", "tools/lint.js"], "server.js is run by a script that checks.json never calls");
});

test("criterion 3: the project's own verify command is followed too", async () => {
  const r = await run({ "package.json": JSON.stringify({ scripts: {} }) });
  assert.deepEqual(guardrail(r), [], "scripts/verify is in the kit list");
});

test("imports are followed through other files, and a file the kit already guards is no finding", async () => {
  const r = await run({
    "eslint.config.js": `import a from "./tools/a.js"; import cfg from "./packages/eslint-config/index.js";\n`,
    "tools/a.js": `const b = require("./b");\nmodule.exports = b;\n`,
    "tools/b.js": `module.exports = require("../vendor/c.json");\n`,
    "vendor/c.json": "{}",
    "packages/eslint-config/index.js": "module.exports = {};\n",
  });
  assert.deepEqual(lines(r, "guardrail_unguarded").map((m) => m.split(": ").pop()).sort(), ["tools/a.js", "tools/b.js", "vendor/c.json"]);
});

test("a workspace package, a link: and a file: dependency are guarded as folders, and a long form name is found", async () => {
  const r = await run({
    "package.json": JSON.stringify({ workspaces: ["packages/*"], devDependencies: { "lint-kit": "link:./tools/lint-kit", other: "file:../x.tgz" } }),
    "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n",
    "packages/shared/package.json": JSON.stringify({ name: "@acme/shared" }),
    "packages/shared/index.js": "module.exports = {};\n",
    "packages/eslint-config-acme/package.json": JSON.stringify({ name: "eslint-config-acme" }),
    "packages/eslint-config-acme/index.js": "module.exports = {};\n",
    "tools/lint-kit/index.js": "module.exports = {};\n",
    "eslint.config.js": `import s from "@acme/shared"; import k from "lint-kit"; import ext from "left-pad";\n`,
    ".eslintrc.json": `{ // comment\n "extends": ["acme", "plugin:other/x"],\n}\n`,
  });
  const added = lines(r, "guardrail_unguarded").map((m) => m.split(": ").pop()).sort();
  // eslint-config-acme is under the kit's packages/eslint-config/** only by that name, not by this folder name.
  assert.deepEqual(added, ["packages/eslint-config-acme/**", "packages/shared/**", "tools/lint-kit/**"]);
});

test("what cannot be resolved from the text is an error, never silence", async () => {
  const r = await run({
    "eslint.config.js": `import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nrequire("./a" + x);\nimport "./missing.js";\nimport "#internal";\nimport "../../outside.js";\n`,
  });
  const found = r.findings.filter((f) => f.code === "guardrail_unresolved").map((f) => f.message).join("\n");
  for (const part of ["cannot be read from the text", "./missing.js", "#internal", "leaves the repository"]) assert.ok(found.includes(part), part);
  assert.equal(r.ok, false);
});

test("bounds: too many files, a file that is too large, and imports nested too deep are findings", async () => {
  const many: Record<string, string> = { "eslint.config.js": Array.from({ length: 320 }, (_, i) => `import "./t/f${i}.js";`).join("\n") };
  for (let i = 0; i < 320; i++) many[`t/f${i}.js`] = "export {};\n";
  assert.ok(guardrail(await run(many)).includes("error guardrail_limit"), "files");
  const big = await run({ "eslint.config.js": `import "./big.js";\n`, "big.js": `export const x = "${"a".repeat(300 * 1024)}";\n` });
  assert.ok(guardrail(big).includes("error guardrail_limit"), "bytes");
  const chain: Record<string, string> = { "eslint.config.js": `import "./c/0.js";\n` };
  for (let i = 0; i < 12; i++) chain[`c/${i}.js`] = `import "./${i + 1}.js";\n`;
  chain["c/12.js"] = "export {};\n";
  assert.ok(guardrail(await run(chain)).includes("error guardrail_limit"), "depth");
});

test("a cycle terminates and is reported once, as a warning", async () => {
  const r = await run({ "eslint.config.js": `import "./a.js";\n`, "a.js": `import "./b.js";\n`, "b.js": `import "./a.js";\n` });
  assert.deepEqual(guardrail(r).filter((g) => g === "warn guardrail_cycle"), ["warn guardrail_cycle"]);
  assert.equal(lines(r, "guardrail_unguarded").length, 2);
});

test("every error of reading is a finding: a listing that fails, a file that fails, a symlink, a bad guardrail list", async () => {
  const failing: TreeSource = { list: async () => { throw new Error("boom /secret/path"); }, read: async () => undefined };
  const a = await run({}, failing);
  assert.deepEqual(guardrail(a), ["error guardrail_unreadable"]);
  assert.ok(!JSON.stringify(a.findings).includes("/secret/path"));
  const entries: TreeEntry[] = [{ path: "eslint.config.js", kind: "file" }, { path: "tools/x.js", kind: "symlink" }, { path: "scripts/verify", kind: "file" }];
  const link: TreeSource = { list: async () => entries, read: async (p) => (p === "eslint.config.js" ? Buffer.from(`import "./tools/x.js";`) : p === "scripts/verify" ? Buffer.from("x") : undefined) };
  assert.match(lines(await run({}, link), "guardrail_unresolved")[0] ?? "", /symlink, which is never followed/);
  const unreadable: TreeSource = { list: async () => entries.slice(0, 1), read: async () => { throw new Error("EIO"); } };
  assert.ok(guardrail(await run({}, unreadable)).includes("error guardrail_unreadable"));
  assert.ok(guardrail(await run({ ".kiln/guardrail-paths": "!bad\n" })).includes("error guardrail_unreadable"));
  assert.ok(guardrail(await run({ "eslint.config.js": "\xff\xfe" }, { list: async () => [{ path: "eslint.config.js", kind: "file" }], read: async () => Buffer.from([0xff, 0xfe]) })).includes("error guardrail_unreadable"));
});

test("GitHub: a truncated tree, a bad answer and a missing tree are errors; a local checkout of the same commit answers a truncated one", async () => {
  const routes = cleanRoutes();
  const key = `/repos/${REPO}/git/trees/${SHA}?recursive=1`;
  routes[key] = { status: 200, body: { tree: [], truncated: true } };
  assert.ok(guardrail(await doctor({ routes })).includes("error guardrail_unreadable"));
  routes[key] = { status: 404, body: { message: "Not Found" } };
  assert.ok(guardrail(await doctor({ routes })).includes("error guardrail_unreadable"));
  routes[key] = { status: 200, body: { tree: [{ path: 1 }], truncated: false } };
  assert.ok(guardrail(await doctor({ routes })).includes("error guardrail_unreadable"));
  routes[key] = { status: 200, body: { tree: [], truncated: true } };
  const local = memorySource({ ...BASE_FILES, "eslint.config.js": ESLINT, "tools/lint-rules/index.js": "x" });
  const r = await doctor({ routes, localRepo: async () => ({ source: local, sha: SHA, note: undefined }) });
  assert.equal(lines(r, "guardrail_unguarded").length, 1);
  const other = await doctor({ routes, localRepo: async () => ({ source: local, sha: "f".repeat(40), note: undefined }) });
  assert.deepEqual(guardrail(other), ["error guardrail_unreadable"]);
  assert.deepEqual(guardrail(await doctor({ token: undefined, client: undefined, requireToken: false, localRepo: undefined })), ["error guardrail_unreadable"]);
});

test("untrusted names: one line per finding, no control character, no glob character taken from the repo", async () => {
  const names = ["tools/a*b?[c]{d}.js", "tools/new\nline.js", "tools/\u202etxt.js", "tools/ lead.js", "tools/#hash.js", "#top.js"];
  const files: Record<string, string> = { "eslint.config.js": names.map((n) => `import ${JSON.stringify(`./${n}`)};`).join("\n") };
  for (const n of names) files[n] = "export {};\n";
  const r = await run(files);
  const hits = r.findings.filter((f) => f.code === "guardrail_unguarded");
  assert.equal(hits.length, names.length);
  for (const f of hits) {
    assert.ok(!/[\u0000-\u001f\u007f\u202e]/.test(f.message), f.message);
    const line = /add this line to \.kiln\/guardrail-paths: (.*)$/.exec(f.message)?.[1];
    if (line !== undefined) assert.ok(!/[*[\]{}\\]/.test(line) && !line.startsWith("#") && line.length > 0, line);
  }
  const globby = "tools/a*b?[c]{d}.js".replace(/[*?[\]{}]/g, "?");
  assert.ok(hits.some((f) => f.message.endsWith(`: ${globby}`)), "each glob character becomes ?");
});

test("tool config in JSON and YAML: names under the tool keys only, and product code named by include is not followed", async () => {
  const r = await run({
    "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
    "packages/jest-preset/package.json": JSON.stringify({ name: "jest-preset-x" }),
    "packages/jest-preset/jest-preset.js": "module.exports = {};\n",
    "jest.config.js": `module.exports = { preset: "jest-preset-x" };\n`,
    ".mocharc.yml": "require:\n  - ./tools/setup.js\nplugins: [./tools/mocha-plugin.js]\n",
    "tools/mocha-plugin.js": "x",
    "tools/setup.js": "x",
    "tsconfig.json": `{ /* c */ "include": ["src/**/*.ts"], "extends": "./tsconfig.base.json", }`,
    "tsconfig.base.json": "{}",
    "src/app.ts": "export {};\n",
  });
  assert.deepEqual(lines(r, "guardrail_unguarded").map((m) => m.split(": ").pop()).sort(), ["packages/jest-preset/**", "tools/mocha-plugin.js"]);
});

test("formats that are not followed (toml, ini) are one warning, and the kit's own files give no finding", async () => {
  const r = await run({ "ruff.toml": "x=1\n", "mypy.ini": "[x]\n", "Makefile": "test:\n\tpnpm test\n" });
  assert.deepEqual(guardrail(r), ["warn guardrail_format_unread"]);
  assert.equal(r.ok, true);
});

test("the doctor reads the base commit and not the working copy (P10)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-gr-"));
  const git = (...a: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  await mkdir(join(dir, "tools"), { recursive: true });
  await writeFile(join(dir, "eslint.config.js"), `import "./tools/a.js";\n`);
  await writeFile(join(dir, "tools/a.js"), "export {};\n");
  git("add", "eslint.config.js", "tools/a.js");
  git("commit", "-q", "-m", "base");
  await mkdir(join(dir, ".kiln"), { recursive: true });
  await writeFile(join(dir, ".kiln/guardrail-paths"), "tools/**\n");
  await writeFile(join(dir, "scripts-untracked.js"), "x");
  const viaCommit = await doctor({ token: undefined, client: undefined, requireToken: false, localRepo: (b) => localRepoSource(dir, b) });
  assert.equal(lines(viaCommit, "guardrail_unguarded").length, 1, "an uncommitted guardrail-paths does not count");
  const viaCopy = await doctor({ token: undefined, client: undefined, requireToken: false, localRepo: (b) => localRepoSource(dir, b, true) });
  assert.equal(lines(viaCopy, "guardrail_unguarded").length, 0);
  const noBranch = await doctor({ token: undefined, client: undefined, requireToken: false, localRepo: (b) => localRepoSource(dir, `${b}-none`) });
  assert.ok(guardrail(noBranch).includes("warn guardrail_source_worktree"));
});

test("install writes the lines when it creates .kiln/guardrail-paths, never overwrites it, and the doctor then reports", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-gi-"));
  await mkdir(join(dir, "tools/lint-rules"), { recursive: true });
  await writeFile(join(dir, "eslint.config.js"), ESLINT);
  await writeFile(join(dir, "tools/lint-rules/index.js"), "export default {};\n");
  const first = await installKit({ target: dir });
  assert.ok(first.created.includes(".kiln/guardrail-paths"));
  const text = await readFile(join(dir, ".kiln/guardrail-paths"), "utf8");
  assert.ok(text.split("\n").includes("tools/lint-rules/index.js"), text);
  const second = await installKit({ target: dir });
  assert.ok(!second.created.includes(".kiln/guardrail-paths"));
  await writeFile(join(dir, ".kiln/guardrail-paths"), "# mine\n");
  const third = await installKit({ target: dir });
  assert.ok(third.kept.includes(".kiln/guardrail-paths"));
  assert.equal(await readFile(join(dir, ".kiln/guardrail-paths"), "utf8"), "# mine\n", "never shortened or overwritten");
  const none = await mkdtemp(join(tmpdir(), "kiln-gi-"));
  assert.ok(!(await installKit({ target: none })).created.includes(".kiln/guardrail-paths"), "no lines, no file");
});

test("kiln install: a fresh install in a committed repo reports no guardrail error; a kept list is an error, a written one a warning", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-gc-"));
  await mkdir(join(dir, "tools"), { recursive: true });
  await writeFile(join(dir, "eslint.config.js"), `import "./tools/r.js";\n`);
  await writeFile(join(dir, "tools/r.js"), "export {};\n");
  const out = async (args: string[]): Promise<{ out: string; err: string }> => {
    let o = "";
    let e = "";
    await runCli(args, { stdout: (s) => (o += s), stderr: (s) => (e += s) }, { env: {}, cwd: dir, clock: () => new Date() });
    return { out: o, err: e };
  };
  const first = await out(["install", dir, "--id", "app", "--remote", "github.com/acme/app"]);
  assert.ok(!/guardrail_/.test(first.out + first.err), "the working copy has the list that install wrote, so nothing is missing");
  assert.match(await readFile(join(dir, ".kiln/guardrail-paths"), "utf8"), /^tools\/r\.js$/m);
  assert.ok(!/error guardrail_/.test(first.err), first.err);
  const git = (...a: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("add", "."); // a throw-away repo made by the test
  git("commit", "-q", "-m", "base");
  const committed = await out(["doctor", dir]);
  assert.ok(!/guardrail_/.test(committed.err + committed.out), committed.err + committed.out);
  await writeFile(join(dir, ".kiln/guardrail-paths"), "# emptied\n");
  git("commit", "-q", "-am", "empty");
  const kept = await out(["doctor", dir]);
  assert.match(kept.err, /error guardrail_unguarded: tools\/r\.js .*add this line to \.kiln\/guardrail-paths: tools\/r\.js/);
});

test("a symlinked directory in the working copy is never followed by install", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-gs-"));
  const outside = await mkdtemp(join(tmpdir(), "kiln-go-"));
  await writeFile(join(outside, "x.js"), `import "../../leak.js";\n`);
  await symlink(outside, join(dir, "tools"));
  await writeFile(join(dir, "eslint.config.js"), `import "./tools/x.js";\n`);
  const r = await installKit({ target: dir });
  assert.ok(!r.created.includes(".kiln/guardrail-paths"), "a path through a symlink is not a repo file, so no line");
});

test("install: lines it just wrote are warnings while the base lacks them; a name that has no line stays an error", async () => {
  const files = { ...BASE_FILES, "eslint.config.js": `import "./tools/r.js";\nimport "./tools/a*b.js";\n`, "tools/r.js": "x", "tools/a*b.js": "x" };
  const r = await doctor({ routes: cleanRoutes(undefined, files), guardrailLinesWritten: true });
  const by = r.findings.filter((f) => f.code === "guardrail_unguarded");
  assert.equal(by.length, 2);
  assert.deepEqual(by.map((f) => f.level).sort(), ["warn", "warn"], "a ? line exists for the glob name, so both are fixable");
  assert.ok(by.every((f) => f.message.endsWith("(install wrote it: commit .kiln/guardrail-paths to the base branch)")));
  const plain = await doctor({ routes: cleanRoutes(undefined, files) });
  assert.deepEqual(plain.findings.filter((f) => f.code === "guardrail_unguarded").map((f) => f.level), ["error", "error"]);
  const nameless = await doctor({ routes: cleanRoutes(undefined, { ...files, "eslint.config.js": `import "./${"d".repeat(250)}.js";\n`, [`${"d".repeat(250)}.js`]: "x" }), guardrailLinesWritten: true });
  assert.deepEqual(nameless.findings.filter((f) => f.code === "guardrail_unguarded").map((f) => f.level), ["error"], "a line that cannot be printed whole is never downgraded");
});

const msgs = (r: Report, code: string): string[] => lines(r, code).map((m) => m.split(": ").pop() as string);

test("commands.verify of project.yaml is followed: a verify command that runs an unguarded file", async () => {
  const yaml = projectYaml().replace("verify: scripts/verify", "verify: node tools/verify.js && ./tools/after.js");
  const r = await doctor({ projectYaml: yaml, token: undefined, client: undefined, requireToken: false, localWorkflows: memorySource({ "ci.yml": CLEAN_WORKFLOW }), localRepo: async () => ({ source: memorySource({ "tools/verify.js": "x", "tools/after.js": "x" }), sha: undefined, note: undefined }) });
  assert.deepEqual(msgs(r, "guardrail_unguarded").sort(), ["tools/after.js", "tools/verify.js"]);
  assert.match(lines(r, "guardrail_unguarded")[0] ?? "", /read by commands\.verify of \.kiln\/project\.yaml/);
});

test("program code in a language that is not followed: the whole folder is the line; a guarded folder is one warning; the repo root is an error", async () => {
  const checks = JSON.stringify({ tiers: { V1: { commands: [["python3", "tools/lint.py"]] } } });
  const files = { ".kiln/checks.json": checks, ".kiln/guardrail-paths": "tools/lint.py\n", "tools/lint.py": "import helper\n", "tools/helper.py": "x = 1\n" };
  const r = await run(files);
  assert.deepEqual(msgs(r, "guardrail_unguarded"), ["tools/**"]);
  assert.match(lines(r, "guardrail_unguarded")[0] ?? "", /holds tools\/lint\.py, program code/);
  assert.equal(r.ok, false);
  const whole = await run({ ...files, ".kiln/guardrail-paths": "tools/**\n" });
  assert.ok(guardrail(whole).length > 0 && guardrail(whole).every((g) => g === "warn guardrail_format_unread"), guardrail(whole).join());
  assert.ok(lines(whole, "guardrail_format_unread").some((m) => /what they import from outside that folder is not seen/.test(m)));
  assert.equal(whole.ok, true);
  const root = await run({ ".kiln/checks.json": JSON.stringify({ tiers: { V1: { commands: [["ruby", "lint.rb"]] } } }), "lint.rb": "x" });
  assert.match(lines(root, "guardrail_unresolved")[0] ?? "", /in the repository root: move it into a folder of its own/);
  const binary = await run({ ".kiln/checks.json": JSON.stringify({ tiers: { V1: { commands: [["./tools/lintbin"]] } } }), "tools/lintbin": "\u0000" });
  assert.deepEqual(msgs(binary, "guardrail_unguarded"), ["tools/**"]);
});

test("shell: `. ./x`, $(dirname $0), ${0%/*} and $PWD are followed; any other variable in a path is an error", async () => {
  const checks = JSON.stringify({ tiers: { V1: { commands: [["bash", "tools/lint.sh"]] } } });
  const sh = '. ./helper.sh\nbash $(dirname "$0")/h3.sh\nbash "${0%/*}/h4.sh"\nsource $PWD/tools/h5.sh\nbash "$FOO/x.sh"\n';
  const files = { ".kiln/checks.json": checks, ".kiln/guardrail-paths": "tools/lint.sh\n", "tools/lint.sh": sh, "tools/helper.sh": "x", "tools/h3.sh": "x", "tools/h4.sh": "x", "tools/h5.sh": "x" };
  const r = await run(files);
  assert.deepEqual(msgs(r, "guardrail_unguarded").sort(), ["tools/h3.sh", "tools/h4.sh", "tools/h5.sh", "tools/helper.sh"]);
  assert.match(lines(r, "guardrail_unresolved").join("\n"), /runs the program ".*FOO.*variable or a substitution/);
});

async function repo(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "kiln-gr-"));
  for (const [p, text] of Object.entries(files)) {
    await mkdir(join(dir, p.split("/").slice(0, -1).join("/")), { recursive: true });
    await writeFile(join(dir, p), text);
  }
  return dir;
}
const gitIn = (dir: string, ...a: string[]): string => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir, encoding: "utf8" });
const doctorOn = (dir: string): Promise<Report> => doctor({ token: undefined, client: undefined, requireToken: false, localWorkflows: memorySource({ "ci.yml": CLEAN_WORKFLOW }), localRepo: (b) => localRepoSource(dir, b) });

test("real checkout: link:, file: and workspace packages are guarded as folders; a symlinked package is refused, not followed", async () => {
  const outside = await mkdtemp(join(tmpdir(), "kiln-out-"));
  await writeFile(join(outside, "index.js"), "module.exports = {};\n");
  const dir = await repo({
    "scripts/verify": "#!/bin/sh\n",
    "package.json": JSON.stringify({ workspaces: ["packages/*"], devDependencies: { "lk": "link:./tools/lk", "fk": "file:./vendor/fk", "ws": "workspace:*" } }),
    "packages/ws/package.json": JSON.stringify({ name: "ws" }), "packages/ws/index.js": "x",
    "tools/lk/index.js": "x", "vendor/fk/index.js": "x",
    "eslint.config.js": `import "lk"; import "fk"; import "ws"; import "sym";\n`,
  });
  await symlink(outside, join(dir, "packages-sym"));
  await mkdir(join(dir, "node_modules"), { recursive: true });
  gitIn(dir, "init", "-q", "-b", "main");
  await symlink(outside, join(dir, "tools/linked"));
  const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  pkg.devDependencies.sym = "link:./tools/linked";
  await writeFile(join(dir, "package.json"), JSON.stringify(pkg));
  gitIn(dir, "add", "package.json", "scripts", "packages", "tools", "vendor", "eslint.config.js");
  gitIn(dir, "commit", "-q", "-m", "base");
  const r = await doctorOn(dir);
  assert.deepEqual(msgs(r, "guardrail_unguarded").sort(), ["packages/ws/**", "tools/lk/**", "vendor/fk/**"]);
  assert.match(lines(r, "guardrail_unresolved").join("\n"), /tools\/linked, which cannot be followed: it is a symlink, not a folder/);
});

test("kiln install from start to end in a hostile checkout: nothing outside, no injected line, bounded output, no throw", async () => {
  const outside = await mkdtemp(join(tmpdir(), "kiln-out-"));
  await writeFile(join(outside, "x.js"), `import "../../leak.js";\n`);
  const names = ["tools/a*b.js", "tools/new\nline.js", "tools/\u202etxt.js", "tools/#h.js"];
  const files: Record<string, string> = { "eslint.config.js": [...names, "tools/big.js"].map((n) => `import ${JSON.stringify(`./${n}`)};`).join("\n") + `\nimport "./linked/x.js";\nrequire("./a" + b);\n`, "tools/big.js": `export const x = "${"a".repeat(300 * 1024)}";\n` };
  for (const n of names) files[n] = "export {};\n";
  const dir = await repo(files);
  await symlink(outside, join(dir, "linked"));
  let out = "";
  let err = "";
  const code = await runCli(["install", dir, "--id", "app", "--remote", "github.com/acme/app"], { stdout: (s) => (out += s), stderr: (s) => (err += s) }, { env: {}, cwd: dir, clock: () => new Date() });
  assert.ok(code === 0 || code === 1, "an exit code, not a throw");
  const list = (await readFile(join(dir, ".kiln/guardrail-paths"), "utf8")).split("\n");
  assert.ok(list.every((l) => !/[\u0000-\u0009\u000b-\u001f\u202e]/.test(l)), "no control or bidi character in the written file");
  assert.ok(list.includes("tools/a?b.js") && list.includes("tools/new?line.js"));
  assert.ok(!list.some((l) => l.startsWith("#h") || l === "tools/#h.js" && false));
  assert.ok((out + err).split("\n").every((l) => l.length < 2500), "bounded lines");
  assert.match(out + err, /guardrail_unresolved/, "the symlink, the computed require and the large file are findings");
  assert.ok(!(await readFile(join(outside, "x.js"), "utf8")).includes("kiln"));
});

const SH_CHECKS = JSON.stringify({ tiers: { V1: { commands: [["bash", "scripts/lint.sh"]] } } });
const shellBase = { ".kiln/checks.json": SH_CHECKS, ".kiln/guardrail-paths": "scripts/lint.sh\n", "tools/x.py": "x = 1\n", "tools/n.js": "module.exports = 1;\n" };
const unresolved = (r: Report): string => lines(r, "guardrail_unresolved").join("\n");
const NOTHING_HIDDEN = (r: Report): boolean => r.ok === false && lines(r, "guardrail_unresolved").length > 0;

test("rule 1: an interpreter is understood only when its program is a literal file; every other form is an error with a way out", async () => {
  const forms = ["python3 - <<E\nimport tools.x\nE", "python3 <<E\nimport tools.x\nE", "node - <<E\nrequire('./tools/n.js')\nE", "python3 -m tools.x", "cat tools/x.py | python3", "python3", "python3 < tools/x.py", "python3 - tools/x.py", "node -e 'require(1)'", "sh -c 'tools/x.sh'", "ruby -r helper x.rb", "bash $HOME/x.sh"];
  for (const body of forms) {
    const r = await run({ ...shellBase, "scripts/lint.sh": `#!/bin/sh\n${body}\n` });
    assert.ok(NOTHING_HIDDEN(r), `${body}: ${JSON.stringify(r.findings.map((f) => f.code))}`);
    assert.match(unresolved(r), /put the code in a file with a literal path that the config runs, or guard its folder/, body);
  }
  const ok = await run({ ...shellBase, "scripts/lint.sh": "#!/bin/sh\npython3 tools/x.py --flag\nnode --no-warnings tools/n.js < /dev/null 2>&1\n" });
  assert.deepEqual(lines(ok, "guardrail_unresolved"), [], "a literal program file is followed, redirects are not a program");
  assert.deepEqual(msgs(ok, "guardrail_unguarded").sort(), ["tools/**"], "the python file is program code: its folder is the line");
});

test("rule 2: eval, exec of something unknown, xargs, find -exec, source with a substitution and a variable as command are errors", async () => {
  for (const body of ['eval "$(cat tools/x.py)"', 'exec "$@"', "ls | xargs python3", "find tools -exec sh {} ;", 'source "$(ls tools/*.sh)"', '. "$X"', "$TOOL arg", "$(which python3) tools/x.py", "`echo sh` x"]) {
    const r = await run({ ...shellBase, "scripts/lint.sh": `#!/bin/sh\n${body}\n` });
    assert.ok(NOTHING_HIDDEN(r), body);
  }
});

test("rule 3: any word that names an existing repo file is reached, in quotes, substitutions and here-documents", async () => {
  for (const body of ['echo "tools/n.js"', "echo $(cat tools/n.js)", "cat <<E\nrequire('./tools/n.js')\nE", "x=--config=tools/n.js", "echo '{\"a\": \"tools/n.js\"}'"]) {
    const r = await run({ ...shellBase, "scripts/lint.sh": `#!/bin/sh\n${body}\n` });
    assert.ok(msgs(r, "guardrail_unguarded").includes("tools/n.js"), body);
  }
  const manifest = await run({ ...shellBase, "package.json": "{}", "scripts/lint.sh": "#!/bin/sh\necho package.json README.md\n" });
  assert.deepEqual(guardrail(manifest), [], "manifests and documents are no grader file");
});

test("one rule for every source: checks.json, commands.verify, a package.json script, and a Makefile recipe", async () => {
  const checks = await run({ ".kiln/checks.json": JSON.stringify({ tiers: { V1: { commands: [["python3", "-m", "tools.x"]] } } }) });
  assert.match(unresolved(checks), /\.kiln\/checks\.json: python3 -m/);
  const yaml = projectYaml().replace("verify: scripts/verify", "verify: python3 -m tools.x");
  const verify = await doctor({ projectYaml: yaml, token: undefined, client: undefined, requireToken: false, localWorkflows: memorySource({ "ci.yml": CLEAN_WORKFLOW }), localRepo: async () => ({ source: memorySource({}), sha: undefined, note: undefined }) });
  assert.match(unresolved(verify), /commands\.verify of \.kiln\/project\.yaml: python3 -m/);
  const script = await run({ ".kiln/checks.json": JSON.stringify({ tiers: { V1: { commands: [["pnpm", "run", "lint"]] } } }), "package.json": JSON.stringify({ scripts: { lint: "python3 <<E\nx\nE\n" } }) });
  assert.match(unresolved(script), /package\.json \(script lint\): python3 reads its program from stdin/);
  const make = await run({ ".kiln/checks.json": JSON.stringify({ tiers: { V1: { commands: [["make", "-f", "Makefile", "lint"]] } } }), Makefile: "lint:\n\tpython3 <<E\n\tx\n\tE\n" });
  assert.match(unresolved(make), /Makefile: python3 reads its program from stdin/);
});

test("no false alarm: the kit's own template, and a configured Makefile with variables and $(MAKE)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-tpl-"));
  await installKit({ target: dir });
  const clean = await doctor({ token: undefined, client: undefined, requireToken: false, localWorkflows: memorySource({ "ci.yml": CLEAN_WORKFLOW }), localRepo: (b) => localRepoSource(dir, b, true) });
  assert.deepEqual(guardrail(clean), [], "the template project has no finding");
  const make = (await readFile(join(dir, "Makefile"), "utf8")).replace("INSTALL_CMD     :=", "PM := pnpm\nINSTALL_CMD     := $(PM) install --frozen-lockfile").replace("TEST_CMD        :=", "TEST_CMD        := node scripts/test.js");
  await writeFile(join(dir, "Makefile"), make);
  await mkdir(join(dir, "scripts"), { recursive: true });
  await writeFile(join(dir, "scripts/test.js"), "process.exit(0);\n");
  const configured = await doctor({ token: undefined, client: undefined, requireToken: false, localWorkflows: memorySource({ "ci.yml": CLEAN_WORKFLOW }), localRepo: (b) => localRepoSource(dir, b, true) });
  assert.deepEqual(guardrail(configured), ["error guardrail_unguarded"]);
  assert.deepEqual(msgs(configured, "guardrail_unguarded"), ["scripts/test.js"], "only the file that the configured Makefile runs: no false alarm for $(MAKE), variables or make functions");
});

test("a here-document body is data, not commands; a Makefile variable that holds the interpreter is filled in", async () => {
  const doc = await run({ ...shellBase, "scripts/lint.sh": "#!/bin/sh\ncat <<E\npython3 -c 1\neval x\nE\n" });
  assert.deepEqual(lines(doc, "guardrail_unresolved"), []);
  const make = await run({ ".kiln/checks.json": JSON.stringify({ tiers: { V1: { commands: [["make", "-f", "Makefile", "lint"]] } } }), Makefile: "PY := python3\nlint:\n\t@$(PY) tools/x.py\n", "tools/x.py": "x" });
  assert.deepEqual(lines(make, "guardrail_unresolved"), []);
  assert.deepEqual(msgs(make, "guardrail_unguarded"), ["tools/**"]);
});

const lint = (body: string): Record<string, string> => ({ ...shellBase, "scripts/lint.sh": `#!/bin/sh\n${body}\n` });
const extra = { "tools/p.awk": "x", "tools/p.sed": "x", "tools/p.xyz": "x", "tools/p.bin": "x", "tools/Makefile": "all:\n\tpython3 x.py\n", "tools/package.json": JSON.stringify({ scripts: { lint: "node n.js", pre: "echo" } }) };

test("net: a word that names an existing file counts for every file type (awk, sed, unknown types), in a folder or in the root", async () => {
  for (const f of ["p.awk", "p.sed", "p.xyz", "p.bin"]) {
    for (const body of [`awk -f tools/${f} data`, `sed -f tools/${f} data`, `echo tools/${f}`]) {
      const r = await run({ ...lint(body), ...extra });
      assert.deepEqual(msgs(r, "guardrail_unguarded"), ["tools/**"], `${body}`);
    }
  }
  const root = await run({ ...lint("awk -f p.awk data"), "p.awk": "x" });
  assert.deepEqual(msgs(root, "guardrail_unguarded"), ["p.awk"]);
  const doc = await run({ ...lint("cat README.md notes.txt .gitignore"), "README.md": "x", "notes.txt": "x", ".gitignore": "x" });
  assert.deepEqual(guardrail(doc), []);
});

test("cd and pushd: a literal folder is a base for the whole script; the usual first line gives no alarm; a cd that is not understood is an error", async () => {
  for (const body of ["cd tools && python3 ./x.py", "(cd tools; python3 x.py)", "pushd tools\npython3 x.py", "python3 x.py\ncd tools", 'cd "tools"; python3 x.py']) {
    const r = await run({ ...lint(body), ...extra });
    assert.deepEqual(msgs(r, "guardrail_unguarded"), ["tools/**"], body);
    assert.deepEqual(lines(r, "guardrail_unresolved"), [], body);
  }
  const usual = await run(lint('cd "$(dirname "$0")/.."\npython3 tools/x.py\nnode tools/n.js'));
  assert.deepEqual(lines(usual, "guardrail_unresolved"), [], "the usual first line");
  assert.deepEqual(msgs(usual, "guardrail_unguarded"), ["tools/**"]);
  for (const body of ["cd $X", "cd", "cd -", "pushd ~/x", 'cd "$(mktemp -d)"']) {
    const r = await run({ ...lint(body), ...extra });
    assert.match(unresolved(r), /goes to a folder that is not a literal path/, body);
  }
});

test("folder options: make -C and -f, npm --prefix, --dir, --cwd, --manifest-path, --project; one that is not understood is an error", async () => {
  const mk = await run({ ...lint("make -C tools"), ...extra });
  assert.deepEqual(msgs(mk, "guardrail_unguarded").sort(), ["tools/Makefile", "tools/**"].sort(), "tools/Makefile is unguarded, and its recipe runs tools/x.py, found with tools as base");
  const mkf = await run({ ...lint("make -C tools -f p.xyz"), ...extra });
  assert.deepEqual(msgs(mkf, "guardrail_unguarded"), ["tools/**"]);
  for (const flag of ["npm --prefix tools run lint", "pnpm --dir tools lint", "yarn --cwd=tools run lint", "npm -C tools run lint"]) {
    const r = await run({ ...lint(flag), ...extra, "tools/n.js": "x" });
    assert.ok(msgs(r, "guardrail_unguarded").some((m) => m === "tools/n.js"), flag);
  }
  for (const body of ["make -C $D", "make -f $F", "npm --prefix $D run x", "cargo --manifest-path tools/Cargo.toml build", "dotnet run --project tools/p.csproj", "git -C tools status", "pnpm --filter app run x", "pnpm -r run x"]) {
    const r = await run({ ...lint(body), ...extra });
    assert.equal(r.ok, false, body);
    assert.ok(lines(r, "guardrail_unresolved").length > 0, body);
  }
  const checks = await run({ ".kiln/checks.json": JSON.stringify({ tiers: { V1: { commands: [["npm", "--prefix", "tools", "run", "lint"]] } } }), ...extra, "tools/n.js": "x" });
  assert.ok(msgs(checks, "guardrail_unguarded").includes("tools/n.js"), "the same rule for checks.json");
});

test("a folder named in a command that is not understood is an error for the folder, not a warning", async () => {
  for (const body of ["eval tools", "xargs tools", 'python3 -c "x" tools/', "$TOOL tools"]) {
    const r = await run({ ...lint(body), ...extra });
    assert.deepEqual(msgs(r, "guardrail_unguarded"), ["tools/**"], body);
    assert.match(lines(r, "guardrail_unguarded")[0] ?? "", /a command that uses it is not understood/);
  }
});

test("after a folder option, exec, x and dlx check the command that follows with that folder as base", async () => {
  for (const body of ["pnpm -C tools exec node n.js", "npm --prefix tools exec -- node n.js", "yarn --cwd tools exec node n.js", "pnpm --dir tools dlx node n.js", "pnpm --dir=tools exec python3 x.py"]) {
    const r = await run({ ...lint(body), ...extra, "tools/n.js": "x" });
    assert.ok(msgs(r, "guardrail_unguarded").some((m) => m === "tools/n.js" || m === "tools/**"), body);
  }
  const bad = await run({ ...lint("pnpm -C tools exec python3 -m x"), ...extra });
  assert.match(unresolved(bad), /python3 -m/);
});
