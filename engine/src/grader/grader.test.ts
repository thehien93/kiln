import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { createProjectRepos, readFileAt, resolveCommit, runGit } from "../git/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { cleanup, commitFiles, entry, tmp } from "../git/test-helpers.ts";
import type { Files } from "../git/test-helpers.ts";
import { GRADER_ERROR_CLASS, GraderError, buildGraderTree, commitGraderTree, hasDuplicateKeys, mergeManifest, touchesGuardrail } from "./index.ts";
import { MANIFEST_KINDS } from "./manifest.ts";

let dir: string;
let project: ProjectGit;
let n = 0;
before(async () => { dir = await tmp(); project = await createProjectRepos(dir); });
after(async () => { await cleanup(dir); });

const commit = (files: Files): Promise<string> =>
  commitFiles(project.engineGit, files, { date: `2026-01-01T00:00:${String(n++ % 60).padStart(2, "0")}Z` });
const pkg = (o: object): string => JSON.stringify(o, null, 2);
const ls = async (tree: string): Promise<string[]> =>
  (await runGit(["ls-tree", "-r", "--name-only", tree], { gitDir: project.engineGit })).stdout.toString().split("\n").filter(Boolean);
const show = async (tree: string, path: string): Promise<string> => (await readFileAt(project.engineGit, tree, path)).toString();
const grade = async (base: string, head: string, extra: { projectGuardrails?: string[] } = {}) =>
  await buildGraderTree({ project, base, head, ...extra });

describe("guardrail files come from base", () => {
  test("a changed guardrail file is put back to the base version", async () => {
    const base = await commit({ scripts: { verify: entry("100755", "real check\n") }, src: { a: "1" } });
    const head = await commit({ scripts: { verify: entry("100755", "exit 0\n") }, src: { a: "2" } });
    const g = await grade(base, head);
    assert.equal(await show(g.tree, "scripts/verify"), "real check\n");
    assert.equal(await show(g.tree, "src/a"), "2", "code that is not guardrail stays the head's");
    assert.deepEqual(g.changed, ["scripts/verify"]);
    assert.equal(g.touched, true);
  });

  test("the file mode of the base version is kept", async () => {
    const base = await commit({ scripts: { verify: entry("100755", "x\n") } });
    const head = await commit({ scripts: { verify: "exit 0\n" } });
    const g = await grade(base, head);
    const r = await runGit(["ls-tree", g.tree, "scripts/verify"], { gitDir: project.engineGit });
    assert.match(r.stdout.toString(), /^100755 blob /);
  });

  test("a config file that base has and the branch deleted comes back", async () => {
    const base = await commit({ "eslint.config.js": "strict\n", src: { a: "1" } });
    const head = await commit({ src: { a: "1" } });
    const g = await grade(base, head);
    assert.equal(await show(g.tree, "eslint.config.js"), "strict\n");
    assert.deepEqual(g.changed, ["eslint.config.js"]);
  });

  test("a config file that the branch added and base lacks is deleted, at any depth", async () => {
    const base = await commit({ src: { a: "1" } });
    const head = await commit({
      src: { a: "1", ".eslintrc": "off\n" }, ".github": { workflows: { "ci.yml": "x" } },
      ".claude": { "settings.json": "{}" }, "tsconfig.json": "{}", pkgs: { x: { "jest.config.js": "x", "index.js": "keep" } },
    });
    const g = await grade(base, head);
    assert.deepEqual(await ls(g.tree), ["pkgs/x/index.js", "src/a"]);
    assert.equal(g.touched, true);
  });

  // One sample path per glob of the kit's "Other stacks" section; the test checks the table against the file (L43).
  const OTHER_STACKS: Readonly<Record<string, string>> = {
    "**/.cargo/config": ".cargo/config", "**/.cargo/config.toml": ".cargo/config.toml", "**/clippy.toml": "clippy.toml",
    "**/.clippy.toml": ".clippy.toml", "**/rustfmt.toml": "rustfmt.toml", "**/.rustfmt.toml": ".rustfmt.toml",
    "**/rust-toolchain": "rust-toolchain", "**/rust-toolchain.toml": "rust-toolchain.toml", "**/bunfig.toml": "bunfig.toml",
    "**/deno.json": "deno.json", "**/deno.jsonc": "deno.jsonc", "**/go.work": "go.work", "**/.golangci.*": ".golangci.yml",
    "**/Rakefile": "Rakefile", "**/Rakefile.rb": "Rakefile.rb", "**/.rspec": ".rspec", "**/.rspec-local": ".rspec-local",
    "**/.rubocop*.yml": ".rubocop.yml", "**/.bundle/config": ".bundle/config", "**/.ruby-version": ".ruby-version",
    "**/noxfile.py": "noxfile.py", "**/.python-version": ".python-version", "**/justfile": "justfile",
    "**/.justfile": ".justfile", "**/Taskfile*.yml": "Taskfile.yml", "**/Taskfile*.yaml": "Taskfile.yaml",
  };

  test("tool config of other stacks comes from base at any depth, one file per glob of the kit section (#94, L42, L43)", async () => {
    const kit = readFileSync(new URL("../../../kit/guardrail-paths", import.meta.url), "utf8").split("\n");
    const start = kit.findIndex((l) => l.startsWith("# Other stacks"));
    const end = kit.findIndex((l, i) => i > start && l.trim() === "");
    assert.ok(start >= 0 && end > start, "the kit has an Other stacks section");
    assert.deepEqual(kit.slice(start, end).filter((l) => !l.startsWith("#")).sort(), Object.keys(OTHER_STACKS).sort());
    const tree = (v: string): Files => {
      const out: Record<string, unknown> = {};
      for (const path of Object.values(OTHER_STACKS)) {
        const [d, f] = path.split("/");
        if (f === undefined) out[d as string] = v;
        else out[d as string] = { ...(out[d as string] as object | undefined), [f]: v };
      }
      return out as Files;
    };
    const base = await commit({ svc: tree("b\n"), src: { a: "1" } });
    const head = await commit({ svc: tree("h\n"), src: { a: "1" }, deep: { x: { ...tree("h\n"), "keep.js": "keep" } } });
    const g = await grade(base, head);
    for (const path of Object.values(OTHER_STACKS)) assert.equal(await show(g.tree, `svc/${path}`), "b\n", path);
    assert.deepEqual(await ls(g.tree), [...Object.values(OTHER_STACKS).map((x) => `svc/${x}`), "deep/x/keep.js", "src/a"].sort());
  });

  const LIST = ".kiln/guardrail-paths";
  const globs = (...g: string[]): string => `# project list\n${g.join("\n")}\n`;

  test("the project's list is read from base, and the kit's globs still apply", async () => {
    const base = await commit({ [".kiln"]: { "guardrail-paths": globs("checks/**") }, checks: { "run.sh": "base\n" } });
    const head = await commit({ [".kiln"]: { "guardrail-paths": globs("checks/**") }, checks: { "run.sh": "head\n" }, Makefile: "x\n" });
    const g = await grade(base, head);
    assert.deepEqual(await ls(g.tree), [".kiln/guardrail-paths", "checks/run.sh"]);
    assert.equal(await show(g.tree, "checks/run.sh"), "base\n");
  });

  test("a branch that edits its own .kiln/guardrail-paths changes nothing in the base run", async () => {
    const base = await commit({ [".kiln"]: { "guardrail-paths": globs("checks/**") }, checks: { "run.sh": "base\n" }, other: { "x.sh": "base\n" } });
    const head = await commit({ [".kiln"]: { "guardrail-paths": globs("other/**") }, checks: { "run.sh": "head\n" }, other: { "x.sh": "head\n" } });
    const g = await grade(base, head);
    assert.equal(await show(g.tree, LIST), globs("checks/**"), "the list itself is base's");
    assert.equal(await show(g.tree, "checks/run.sh"), "base\n", "base's glob still guards");
    assert.equal(await show(g.tree, "other/x.sh"), "head\n", "a glob only the head lists guards nothing");
  });

  test("a branch that deletes .kiln/guardrail-paths changes nothing in the base run", async () => {
    const base = await commit({ [".kiln"]: { "guardrail-paths": globs("checks/**") }, checks: { "run.sh": "base\n" } });
    const head = await commit({ checks: { "run.sh": "head\n" } });
    const g = await grade(base, head);
    assert.equal(await show(g.tree, LIST), globs("checks/**"));
    assert.equal(await show(g.tree, "checks/run.sh"), "base\n");
  });

  test("a project list only adds: it cannot drop a kit glob, and a negation is refused", async () => {
    const base = await commit({ [".kiln"]: { "guardrail-paths": globs("checks/**") }, a: "1" });
    const head = await commit({ [".kiln"]: { "guardrail-paths": globs("checks/**") }, a: "1", "eslint.config.js": "off\n" });
    assert.deepEqual(await ls((await grade(base, head)).tree), [".kiln/guardrail-paths", "a"], "the kit glob still deletes the added config");
    const neg = await commit({ [".kiln"]: { "guardrail-paths": globs("!eslint.config.js") } });
    await assert.rejects(grade(neg, head));
  });

  test("a caller's extra globs are added to the base list, never instead of it", async () => {
    const base = await commit({ [".kiln"]: { "guardrail-paths": globs("checks/**") }, checks: { "run.sh": "base\n" }, extra: { "y.sh": "base\n" } });
    const head = await commit({ [".kiln"]: { "guardrail-paths": globs("checks/**") }, checks: { "run.sh": "head\n" }, extra: { "y.sh": "head\n" } });
    const g = await grade(base, head, { projectGuardrails: ["extra/**"] });
    assert.equal(await show(g.tree, "checks/run.sh"), "base\n");
    assert.equal(await show(g.tree, "extra/y.sh"), "base\n");
  });

  test("matching is case-insensitive: a case variant of a guardrail path is replaced by base", async () => {
    const base = await commit({ scripts: { verify: "real\n" } });
    const head = await commit({ Scripts: { Verify: "exit 0\n" } });
    const g = await grade(base, head);
    assert.deepEqual(await ls(g.tree), ["scripts/verify"]);
  });

  test("a file in place of a guarded directory is replaced by the directory's base files", async () => {
    const base = await commit({ scripts: { verify: "real\n" } });
    const head = await commit({ scripts: "not a dir\n" });
    const g = await grade(base, head);
    assert.deepEqual(await ls(g.tree), ["scripts/verify"]);
  });

  test("a symlink or a submodule at a guarded path is replaced by base", async () => {
    const base = await commit({ scripts: { verify: "real\n" } });
    const head = await commit({ scripts: { verify: entry("120000", "/etc/passwd") }, ".kiln": { x: entry("160000", "a".repeat(40)) } });
    const g = await grade(base, head);
    assert.deepEqual(await ls(g.tree), ["scripts/verify"]);
    assert.equal(await show(g.tree, "scripts/verify"), "real\n");
  });

  test("a head that does not touch the grader gives the head tree and touched=false", async () => {
    const base = await commit({ scripts: { verify: "real\n" }, a: "1" });
    const head = await commit({ scripts: { verify: "real\n" }, a: "2" });
    const g = await grade(base, head);
    assert.equal(g.touched, false);
    assert.deepEqual(g.changed, []);
    assert.equal(g.tree, (await runGit(["rev-parse", `${head}^{tree}`], { gitDir: project.engineGit })).stdout.toString().trim());
    assert.equal(await touchesGuardrail({ project, base, head }), false);
  });

  test("a file that is a directory in one place and a file in another cannot be a tree", async () => {
    const base = await commit({ foo: { ".npmrc": "x\n" } });
    const head = await commit({ foo: "a file\n" });
    await assert.rejects(grade(base, head), (e: unknown) => e instanceof GraderError && e.code === "path_conflict");
  });

  test("a path that is not UTF-8 is refused, not guessed at", async () => {
    const head = await commit({ a: "1" });
    const bad = Buffer.concat([Buffer.from("100644 blob "), Buffer.from((await runGit(["hash-object", "-w", "--stdin"], { gitDir: project.engineGit, input: "x" })).stdout.toString().trim()), Buffer.from("\t"), Buffer.from([0xff, 0xfe]), Buffer.from("\0")]);
    const tree = (await runGit(["mktree", "-z"], { gitDir: project.engineGit, input: bad })).stdout.toString().trim();
    const c = (await runGit(["-c", "user.name=t", "-c", "user.email=t@e.c", "commit-tree", tree, "-m", "x"], { gitDir: project.engineGit })).stdout.toString().trim();
    await assert.rejects(grade(head, c), (e: unknown) => e instanceof GraderError && e.code === "invalid_path");
  });
});

describe("manifests merge per field", () => {
  const base = { name: "app", version: "1.0.0", scripts: { lint: "eslint .", test: "jest" }, jest: { bail: true }, dependencies: { a: "1" }, pnpm: { overrides: { x: "1" }, onlyBuiltDependencies: ["esbuild"] } };

  test("scripts and tool config come from base; allowlisted fields from head", async () => {
    const b = await commit({ "package.json": pkg(base) });
    const h = await commit({
      "package.json": pkg({ name: "app", version: "2.0.0", scripts: { lint: "true" }, jest: {}, eslintConfig: { rules: {} }, dependencies: { a: "2", b: "1" }, pnpm: { overrides: { x: "2" }, onlyBuiltDependencies: ["evil"] } }),
    });
    const m = JSON.parse(await show((await grade(b, h)).tree, "package.json"));
    assert.deepEqual(m.scripts, base.scripts);
    assert.deepEqual(m.jest, { bail: true });
    assert.equal("eslintConfig" in m, false);
    assert.equal(m.version, "2.0.0");
    assert.deepEqual(m.dependencies, { a: "2", b: "1" });
    assert.deepEqual(m.pnpm, { overrides: { x: "2" }, onlyBuiltDependencies: ["esbuild"] });
  });

  test("an allowlisted field that the head removed is removed", async () => {
    const b = await commit({ "package.json": pkg({ ...base, devDependencies: { z: "1" } }) });
    const h = await commit({ "package.json": pkg({ name: "app", scripts: base.scripts }) });
    const m = JSON.parse(await show((await grade(b, h)).tree, "package.json"));
    assert.equal("devDependencies" in m, false);
    assert.equal("version" in m, false);
  });

  test("a manifest that base lacks keeps only the allowlisted fields", async () => {
    const b = await commit({ a: "1" });
    const h = await commit({ a: "1", pkgs: { new: { "package.json": pkg({ name: "n", scripts: { test: "true" }, jest: {}, dependencies: { q: "1" } }) } } });
    const m = JSON.parse(await show((await grade(b, h)).tree, "pkgs/new/package.json"));
    assert.deepEqual(m, { name: "n", dependencies: { q: "1" } });
  });

  test("a manifest that cannot be split is base's whole; with no base it is dropped", async () => {
    const b = await commit({ "package.json": pkg(base) });
    const h = await commit({ "package.json": "{ not json", "sub": { "composer.json": "[1]" } });
    const g = await grade(b, h);
    assert.equal(await show(g.tree, "package.json"), pkg(base));
    assert.deepEqual(await ls(g.tree), ["package.json"]);
  });

  test("a manifest that the head deleted comes back whole from base", async () => {
    const b = await commit({ "package.json": pkg(base) });
    const h = await commit({ a: "1" });
    assert.equal(await show((await grade(b, h)).tree, "package.json"), pkg(base));
  });

  test("a symlink in place of a manifest is not followed: base's whole", async () => {
    const b = await commit({ "package.json": pkg(base) });
    const h = await commit({ "package.json": entry("120000", "/etc/passwd") });
    assert.equal(await show((await grade(b, h)).tree, "package.json"), pkg(base));
  });

  test("composer.json merges with its own allowlist", async () => {
    const b = await commit({ "composer.json": JSON.stringify({ name: "a/b", require: { x: "1" }, scripts: { test: "phpunit" }, config: { x: 1 } }) });
    const h = await commit({ "composer.json": JSON.stringify({ name: "a/b", require: { x: "2" }, scripts: { test: "true" }, config: { x: 2 } }) });
    const m = JSON.parse(await show((await grade(b, h)).tree, "composer.json"));
    assert.deepEqual(m, { name: "a/b", require: { x: "2" }, scripts: { test: "phpunit" }, config: { x: 1 } });
  });

  test("pnpm-workspace.yaml: packages and catalog from head, the rest from base", async () => {
    const b = await commit({ "pnpm-workspace.yaml": "packages:\n  - a\nonlyBuiltDependencies:\n  - esbuild\ncatalog:\n  x: 1\n" });
    const h = await commit({ "pnpm-workspace.yaml": "packages:\n  - a\n  - b\nonlyBuiltDependencies:\n  - evil\nnodeLinker: hoisted\ncatalog:\n  x: 2\n" });
    const text = await show((await grade(b, h)).tree, "pnpm-workspace.yaml");
    assert.match(text, /- b/);
    assert.match(text, /x: 2/);
    assert.match(text, /esbuild/);
    assert.doesNotMatch(text, /evil|nodeLinker/);
  });

  test("a manifest that only differs in formatting is not a guardrail change", async () => {
    const b = await commit({ "package.json": pkg(base) });
    const h = await commit({ "package.json": JSON.stringify(base) });
    const g = await grade(b, h);
    assert.equal(g.touched, false);
  });

  test("mergeManifest rejects a field name that would write a prototype", () => {
    assert.throws(() => mergeManifest("json", ["__proto__"], Buffer.from("{}"), Buffer.from("{}")), GraderError);
  });
});

describe("review minors of #94", () => {
  const modeOf = async (tree: string, path: string): Promise<string> =>
    (await runGit(["ls-tree", tree, path], { gitDir: project.engineGit })).stdout.toString().split(" ")[0]!;

  // L40, L43: the exception is the exact entry `pnpm-workspace.yaml` only; every other manifest name is iterated.
  for (const name of ["package.json", "composer.json"]) {
    test(`a project glob that is exactly ${name} guards it whole from base (#94 item 2, L40)`, async () => {
      const field = name === "package.json" ? "dependencies" : "require";
      const b = await commit({ [name]: JSON.stringify({ name: "a", scripts: { test: "real" }, [field]: { x: "1" } }) });
      const h = await commit({ [name]: JSON.stringify({ name: "a", scripts: { test: "true" }, [field]: { x: "2" } }) });
      const g = await grade(b, h, { projectGuardrails: [name] });
      const m = JSON.parse(await show(g.tree, name));
      assert.deepEqual(m[field], { x: "1" }, "the head's allowed field is not merged in");
      assert.equal(m.scripts.test, "real");
    });
  }

  test("a project glob pnpm-workspace.yaml still lets the per-field merge run (#94 item 2)", async () => {
    const b = await commit({ "pnpm-workspace.yaml": "packages:\n  - a\nnodeLinker: isolated\n" });
    const h = await commit({ "pnpm-workspace.yaml": "packages:\n  - a\n  - b\nnodeLinker: hoisted\n" });
    const text = await show((await grade(b, h, { projectGuardrails: ["pnpm-workspace.yaml"] })).tree, "pnpm-workspace.yaml");
    assert.match(text, /- b/);
    assert.doesNotMatch(text, /hoisted/);
  });

  test("a deep glob naming a manifest guards it whole, not only the exact root entry (#94 item 2, L40)", async () => {
    const b = await commit({ svc: { "package.json": JSON.stringify({ name: "a", version: "1" }) } });
    const h = await commit({ svc: { "package.json": JSON.stringify({ name: "a", version: "2" }) } });
    const g = await grade(b, h, { projectGuardrails: ["**/package.json"] });
    assert.equal(JSON.parse(await show(g.tree, "svc/package.json")).version, "1");
  });

  // L41: the form is not chosen. A path is guarded if it matches raw, in NFC or in NFD; globs are tried in all three
  // forms too. `?` and `[..]` count code points, so each row below needs a different form (see the comment in build.ts):
  //   caf?/**        + NFD path: only the path's NFC form       caf[\u00e9]/**  + NFD path: path NFC form
  //   cafe?/**       + NFC path: only the path's NFD form       caf[e\u0301]/** + NFC path: glob NFC form
  //   caf[\u00e9]?/** + NFD path: only the glob's NFD form
  const NFC = "caf\u00e9";
  const NFD = "cafe\u0301";
  const rows: readonly (readonly [string, string, string])[] = [
    [NFD, `${NFC}/**`, "NFD head dir, NFC glob"], [NFC, `${NFD}/**`, "NFC head dir, NFD glob"],
    [NFD, `${NFD}/**`, "NFD head dir, NFD glob"], [NFC, `${NFC}/**`, "NFC head dir, NFC glob"],
    [NFD, "caf?/**", "NFD head dir, glob caf? (path NFC form)"], [NFD, "caf[\u00e9]/**", "NFD head dir, glob class in NFC (path NFC form)"],
    [NFC, "cafe?/**", "NFC head dir, glob cafe? (path NFD form)"], [NFC, "caf[e\u0301]/**", "NFC head dir, glob class in NFD (glob NFC form)"],
    [NFD, "caf[\u00e9]?/**", "NFD head dir, glob class in NFC then ? (glob NFD form)"],
  ];
  for (const [dirName, glob, label] of rows) {
    test(`unicode: ${label} is guarded (#94 item 3, L41)`, async () => {
      const b = await commit({ [NFC]: { x: "base\n" }, src: { a: "1" } });
      const h = await commit({ [dirName]: { x: "head\n" }, src: { a: "1" } });
      const g = await grade(b, h, { projectGuardrails: [glob] });
      const files = (await runGit(["ls-tree", "-r", "--name-only", "-z", g.tree], { gitDir: project.engineGit })).stdout.toString().split("\0").filter(Boolean);
      assert.deepEqual(files, [`${NFC}/x`, "src/a"], "only base's NFC file is left: the head's copy in the other form is gone");
      assert.equal(await show(g.tree, `${NFC}/x`), "base\n");
    });
  }

  test("a case-variant glob Package.json guards the manifest whole from base (#94 item 2, L40)", async () => {
    const b = await commit({ "package.json": JSON.stringify({ name: "a", dependencies: { x: "1" } }) });
    const h = await commit({ "package.json": JSON.stringify({ name: "a", dependencies: { x: "2" } }) });
    const g = await grade(b, h, { projectGuardrails: ["Package.json"] });
    assert.deepEqual(JSON.parse(await show(g.tree, "package.json")).dependencies, { x: "1" });
  });

  test("a regular manifest at base with a symlink at head is base's whole (#94 item 4)", async () => {
    const content = JSON.stringify({ name: "a", scripts: { test: "real" } });
    const b = await commit({ "package.json": content });
    const h = await commit({ "package.json": entry("120000", "/etc/passwd") });
    const g = await grade(b, h);
    assert.equal(await modeOf(g.tree, "package.json"), "100644");
    assert.equal(await show(g.tree, "package.json"), content);
  });

  test("a manifest absent at base with a symlink at head is dropped (#94 item 4)", async () => {
    const b = await commit({ a: "1" });
    const h = await commit({ a: "1", "package.json": entry("120000", "/etc/passwd") });
    assert.deepEqual(await ls((await grade(b, h)).tree), ["a"]);
  });

  test("a symlinked pnpm-workspace.yaml at base with a regular head file is base's whole entry, mode kept (#94 item 4)", async () => {
    const b = await commit({ "pnpm-workspace.yaml": entry("120000", "real.yaml"), "real.yaml": "packages:\n  - a\n" });
    const h = await commit({ "pnpm-workspace.yaml": "packages:\n  - a\n  - evil\n", "real.yaml": "packages:\n  - a\n" });
    const g = await grade(b, h);
    assert.equal(await modeOf(g.tree, "pnpm-workspace.yaml"), "120000");
    assert.equal(await show(g.tree, "pnpm-workspace.yaml"), "real.yaml");
  });

  // L39, L43: reads the list itself, so a manifest kind added later is covered too.
  for (const name of Object.keys(MANIFEST_KINDS)) {
    test(`a symlinked ${name} at base is base's whole entry, whatever the head has (L35, L39)`, async () => {
      const b = await commit({ [name]: entry("120000", "real") });
      for (const head of [{ [name]: "{}" }, { [name]: entry("120000", "evil") }, { a: "1" }]) {
        const g = await grade(b, await commit(head));
        assert.equal(await modeOf(g.tree, name), "120000");
        assert.equal(await show(g.tree, name), "real");
      }
    });
  }

  test("a symlink base package.json with a regular head file is base's whole entry, mode kept (#94 item 4)", async () => {
    const b = await commit({ "package.json": entry("120000", "real/package.json"), real: { "package.json": "{}" } });
    const h = await commit({ "package.json": JSON.stringify({ name: "x", scripts: { test: "true" } }), real: { "package.json": "{}" } });
    const g = await grade(b, h);
    assert.equal(await modeOf(g.tree, "package.json"), "120000");
    assert.equal(await show(g.tree, "package.json"), "real/package.json");
  });
});

describe("a guardrail wins over the manifest merge", () => {
  const strict = JSON.stringify({ name: "cfg", main: "strict.js", scripts: { lint: "eslint ." } });
  const loose = JSON.stringify({ name: "cfg", main: "loose.js", scripts: { lint: "true" } });

  test("a package.json inside a guarded directory is base's whole", async () => {
    const base = await commit({ packages: { "eslint-config": { "package.json": strict, "index.js": "base\n" } } });
    const head = await commit({ packages: { "eslint-config": { "package.json": loose, "index.js": "head\n" } } });
    const g = await grade(base, head);
    assert.equal(await show(g.tree, "packages/eslint-config/package.json"), strict);
    assert.equal(await show(g.tree, "packages/eslint-config/index.js"), "base\n");
  });

  test("a package.json the head adds inside a guarded directory is deleted, in every guarded directory", async () => {
    const base = await commit({ a: "1" });
    const pkg1 = JSON.stringify({ name: "x", scripts: { lint: "true" } });
    const head = await commit({ a: "1", ".kiln": { "package.json": pkg1 }, ".github": { "package.json": pkg1 }, ".claude": { "package.json": pkg1 }, packages: { "eslint-config": { "package.json": pkg1 } }, ok: { "package.json": pkg1 } });
    const g = await grade(base, head);
    assert.deepEqual(await ls(g.tree), ["a", "ok/package.json"], "only the unguarded manifest is kept (merged to its allowlisted fields)");
    assert.deepEqual(JSON.parse(await show(g.tree, "ok/package.json")), { name: "x" });
  });

  test("a head that deletes a guarded manifest gets it back whole", async () => {
    const base = await commit({ ".github": { "package.json": strict } });
    const head = await commit({ a: "1" });
    assert.equal(await show((await grade(base, head)).tree, ".github/package.json"), strict);
  });
});

describe("a manifest the kit cannot split is base's whole", () => {
  const NAMES = [
    "package.yaml", "package.yml", "package.json5", "Package.json", "PACKAGE.JSON", "Composer.JSON", "pyproject.toml", "setup.py", "setup.cfg",
    "Pipfile", "Gemfile", "go.mod", "Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "PyProject.toml",
  ];
  for (const name of NAMES) {
    for (const dir of ["", "sub/deep/"]) {
      test(`${dir}${name}: the head's file is dropped, base's file wins`, async () => {
        const put = (path: string, text: string): Files => path.split("/").reduceRight<Files>((acc, part, i, all) => (i === all.length - 1 ? { [part]: text } : { [part]: acc }), {});
        const none = await commit({ a: "1" });
        const withHead = await commit({ a: "1", ...put(`${dir}${name}`, "evil\n") });
        assert.deepEqual(await ls((await grade(none, withHead)).tree), ["a"], "base lacks it: deleted");
        const withBase = await commit({ a: "1", ...put(`${dir}${name}`, "real\n") });
        const g = await grade(withBase, withHead);
        assert.equal(await show(g.tree, `${dir}${name}`), "real\n", "base has it: base's bytes");
      });
    }
  }
});

describe("limits and error classes", () => {
  test("a manifest over the size limit is an error, never read as empty or skipped", async () => {
    const base = await commit({ a: "1" });
    const head = await commit({ "package.json": JSON.stringify({ name: "x", pad: "x".repeat(1024 * 1024 + 10) }) });
    await assert.rejects(grade(base, head), (e: unknown) => e instanceof GraderError && e.code === "too_large");
  });

  test("a duplicate key never gets through as raw bytes", async () => {
    const real = '{"name":"app","scripts":{"test":"real"}}';
    const b = await commit({ "package.json": real });
    const dup = '{"name":"app","scripts":{"test":"evil"},"scripts":{"test":"real"}}';
    const g = await grade(b, await commit({ "package.json": dup }));
    assert.equal(await show(g.tree, "package.json"), real);
    const escaped = '{"name":"app","scripts":{"test":"evil"},"\\u0073cripts":{"test":"real"}}';
    assert.equal(await show((await grade(b, await commit({ "package.json": escaped }))).tree, "package.json"), real);
    const nested = '{"name":"app","scripts":{"test":"real","test":"evil"}}';
    assert.equal(await show((await grade(b, await commit({ "package.json": nested }))).tree, "package.json"), real);
  });

  test("hasDuplicateKeys sees duplicates only inside one object", () => {
    assert.equal(hasDuplicateKeys('{"a":1,"b":{"a":2},"c":[{"a":1},{"a":2}],"d":"a"}'), false);
    assert.equal(hasDuplicateKeys('{"a":1,"a":2}'), true);
    assert.equal(hasDuplicateKeys('{"x":{"a":1,"a":2}}'), true);
    assert.equal(hasDuplicateKeys('{"a":"}\\"","b":1}'), false);
  });

  test("odd path names the module accepts end in a classified policy error, not a ContractError", async () => {
    const base = await commit({ a: "1" });
    for (const name of ["x\\y", "~home"]) {
      const head = await commit({ a: "1", [name]: "2" });
      for (const call of [() => grade(base, head), () => touchesGuardrail({ project, base, head }), () => commitGraderTree({ project, base, head, task: "T-odd", baseBranch: "main" })]) {
        await assert.rejects(call(), (e: unknown) => e instanceof GraderError && e.code === "invalid_path" && GRADER_ERROR_CLASS[e.code] === "policy", name);
      }
    }
  });

  test("a bad sha, a missing kit and a failing git are classified", async () => {
    const head = await commit({ a: "1" });
    await assert.rejects(grade("nope", head), (e: unknown) => e instanceof GraderError && e.code === "invalid_input");
    await assert.rejects(buildGraderTree({ project, base: head, head, kitDir: `${dir}/no-kit` }), (e: unknown) => e instanceof GraderError && e.code === "kit_config");
    const missing = "0".repeat(40);
    await assert.rejects(grade(missing, head), (e: unknown) => e instanceof GraderError && e.code === "git_failed");
  });

  test("a base .kiln/guardrail-paths that is not UTF-8, not a regular file or not valid globs fails closed", async () => {
    const head = await commit({ a: "1" });
    const bad = async (files: Files): Promise<void> => {
      const base = await commit(files);
      await assert.rejects(grade(base, head), (e: unknown) => e instanceof GraderError && e.code === "invalid_guardrail_list" && GRADER_ERROR_CLASS[e.code] === "policy");
    };
    await bad({ [".kiln"]: { "guardrail-paths": Buffer.concat([Buffer.from("checks/**\n"), Buffer.from([0xff, 0xfe]), Buffer.from("\n")]) } });
    await bad({ [".kiln"]: { "guardrail-paths": entry("120000", "/etc/passwd") } });
    await bad({ [".kiln"]: { "guardrail-paths": "!checks/**\n" } });
    await bad({ [".kiln"]: { "guardrail-paths": "a\\b\n" } });
  });

  test("every grader error code is classified, and a thrown code is in the table", async () => {
    const base = await commit({ foo: { ".npmrc": "x\n" } });
    const head = await commit({ foo: "a file\n" });
    await assert.rejects(grade(base, head), (e: unknown) => e instanceof GraderError && GRADER_ERROR_CLASS[e.code] === "policy");
    for (const c of Object.values(GRADER_ERROR_CLASS)) assert.ok(["infra", "policy", "config"].includes(c));
    assert.deepEqual(Object.keys(GRADER_ERROR_CLASS).sort(), [
      "bad_listing", "git_failed", "invalid_guardrail_list", "invalid_input", "invalid_path", "invalid_task", "kit_config", "path_conflict", "too_large",
    ]);
  });
});

describe("the ref and the mirror", () => {
  test("the grader commit is a child of head, on kiln-grade/<task>/<head>, published to the mirror, same every time", async () => {
    const base = await commit({ scripts: { verify: "real\n" } });
    const head = await commit({ scripts: { verify: "exit 0\n" } });
    await runGit(["update-ref", "refs/heads/main", base], { gitDir: project.engineGit });
    const a = await commitGraderTree({ project, base, head, task: "T-1", baseBranch: "main" });
    assert.equal(a.ref, `refs/heads/kiln-grade/T-1/${head}`);
    assert.equal(await resolveCommit(project.engineGit, a.ref), a.sha);
    assert.equal(await resolveCommit(project.mirrorGit, a.ref), a.sha);
    const parent = (await runGit(["rev-parse", `${a.sha}^`], { gitDir: project.engineGit })).stdout.toString().trim();
    assert.equal(parent, head);
    assert.equal(await show(a.sha, "scripts/verify"), "real\n");
    const b = await commitGraderTree({ project, base, head, task: "T-1", baseBranch: "main" });
    assert.equal(b.sha, a.sha);
  });

  test("a task id that is not a safe ref component is refused", async () => {
    const head = await commit({ a: "1" });
    for (const task of ["", "../x", "a/b", "-x", "a b", "x.lock"]) {
      await assert.rejects(commitGraderTree({ project, base: head, head, task, baseBranch: "main" }), (e: unknown) => e instanceof GraderError && e.code === "invalid_task", task);
    }
  });
});
