import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GraderError } from "../grader/errors.ts";
import { ContractError } from "../contract/errors.ts";
import { DbError, InvalidSpecError, SlotCreateError } from "../workspace/index.ts";
import { ExportRejectedError, VERIFY_ERROR_CLASS, VerifyInfraError, VerifyInputError, classifyVerifyError } from "./errors.ts";
import { exportTreeObject } from "./export.ts";
import { MAX_LINKS, MAX_LINK_TARGET_BYTES } from "./link-targets.ts";
import { MAX_GUARDED_FILES, UNMOUNTABLE, assertChainOutside, assertGuardedOutside, planGraderFiles } from "./grader-files.ts";
import { toVerifyError } from "./report.ts";
import { buildFixture } from "./test-fixture.ts";
import type { Fixture } from "./test-fixture.ts";

let fx: Fixture;
before(async () => { fx = await buildFixture(); });
after(async () => { await fx.cleanup(); });

const tarNames = (tar: Buffer): string[] => {
  const dir = mkdtempSync(join(tmpdir(), "kiln-tarlist-"));
  const f = join(dir, "x.tar");
  writeFileSync(f, tar);
  return execFileSync("tar", ["-tf", f], { encoding: "utf8" }).split("\n").filter((l) => l !== "" && !l.endsWith("/")).sort();
};

describe("planGraderFiles on real git trees (L49)", () => {
  test("the kit fixture: guardrail files and manifests are exported, nothing else; scripts/verify keeps its mode", async () => {
    const sha = await fx.commit({ "src/app.ts": "x\n", "package.json": "{}\n", "packages/a/package.json": "{}\n", "docs/readme.md": "x\n", "sub/tsconfig.base.json": "{}\n" });
    const g = await planGraderFiles({ project: fx.project, sha });
    for (const p of ["scripts/verify", "Makefile", ".kiln/project.yaml", "package.json", "packages/a/package.json", "sub/tsconfig.base.json", "AGENTS.md"]) assert.ok(g.paths.includes(p), p);
    for (const p of ["src/app.ts", "docs/readme.md"]) assert.ok(!g.paths.includes(p), p);
    assert.deepEqual(tarNames(g.files.tar), [...g.paths].sort());
    assert.ok(g.mounts.includes("scripts/verify") && g.mounts.includes("Makefile"), "guardrail files are mounted");
    assert.ok(g.paths.includes("package.json") && !g.mounts.includes("package.json"), "a manifest is compared, not mounted (an install may write it)");
    assert.ok(g.mounts.every((p) => g.paths.includes(p)));
  });
  test("pnpm-workspace.yaml is both a manifest and a guardrail glob: it is mounted", async () => {
    const sha = await fx.commit({ "pnpm-workspace.yaml": "packages: []\n" });
    assert.ok((await planGraderFiles({ project: fx.project, sha })).mounts.includes("pnpm-workspace.yaml"));
  });
  test("the project's own list comes from THIS commit (.kiln/guardrail-paths), and a caller's list adds to it", async () => {
    const sha = await fx.commit({ ".kiln/guardrail-paths": "custom/**\n", "custom/rule.txt": "x\n", "extra/x.txt": "x\n", "other/y.txt": "y\n" });
    const g = await planGraderFiles({ project: fx.project, sha, projectGuardrails: ["extra/**"] });
    assert.ok(g.paths.includes("custom/rule.txt") && g.paths.includes("extra/x.txt") && !g.paths.includes("other/y.txt"));
  });
  test("a manifest in another ecosystem (Cargo, Go, Composer, pyproject) is exported too (L39)", async () => {
    const sha = await fx.commit({ "Cargo.toml": "x\n", "go.mod": "x\n", "composer.json": "{}\n", "pyproject.toml": "x\n", "Gemfile": "x\n" });
    const g = await planGraderFiles({ project: fx.project, sha });
    for (const p of ["Cargo.toml", "go.mod", "composer.json", "pyproject.toml", "Gemfile"]) assert.ok(g.paths.includes(p), p);
  });
  test("symlinks of the tree are recorded, and a guarded path that is a symlink or a submodule refuses the head", async () => {
    const ok = await fx.commit({ "docs/link": ["120000", "readme.md"] });
    assert.ok((await planGraderFiles({ project: fx.project, sha: ok })).linkTargets.get("docs/link") === Buffer.from("readme.md").toString("base64"));
    for (const [name, tuple] of [["jest.config.js", ["160000", "a".repeat(40)]]] as const) {
      const sha = await fx.commit({ [name]: [...tuple] });
      await assert.rejects(planGraderFiles({ project: fx.project, sha }), (err: unknown) => err instanceof ExportRejectedError && /not a regular file/.test(err.message), name);
    }
  });
  const b64 = (t: string): string => Buffer.from(t).toString("base64");
  const refused = (sha: string, re: RegExp, label: string): Promise<void> => assert.rejects(planGraderFiles({ project: fx.project, sha }), (err: unknown) => err instanceof ExportRejectedError && re.test(err.message), label);

  test("rule 2 (the reproductions): a guardrail symlink that leaves the repository is graded as absent, whatever the target is on any host", async () => {
    const targets: Array<[string, string]> = [
      [".kiln/verify.json", "/tmp/kiln-abc/secret"], [".eslintrc.json", "/var/run/x"], [".eslintrc.yml", "/var/lock/x"], ["tsconfig.json", "/etc/passwd"],
      [".eslintrc.js", "/opt/kiln/kiln-walk.mjs"], ["jest.config.js", "/usr/local/lib/node_modules/x/index.js"], ["babel.config.js", "../../outside.js"], [".claude/rel.md", "../../../x"], [".claude/viaabs.md", "rel.md"],
    ];
    const sha = await fx.commit({ "src/keep.ts": "x\n", ...Object.fromEntries(targets.map(([n, t]) => [n, ["120000", t] as [string, string]])) });
    const g = await planGraderFiles({ project: fx.project, sha });
    assert.deepEqual([...g.absent].sort(), [...targets].sort());
    assert.equal(g.guardedLinks.size, 0);
    for (const [n] of targets) assert.ok(!g.paths.includes(n) && !g.mounts.includes(n), n);
    assert.equal(g.notes.length, targets.length);
    assert.match(g.notes[0]!, /^graded as absent: ".*" -> ".*"$/);
    assert.deepEqual(tarNames((await exportTreeObject(fx.project, g.checkoutTree!)).tar).filter((n) => targets.some(([t]) => t === n)), [], "the checkout tree has none of them");
    assert.ok(tarNames((await exportTreeObject(fx.project, g.checkoutTree!)).tar).includes("src/keep.ts"));
    assert.equal(await planGraderFiles({ project: fx.project, sha: fx.sha }).then((x) => x.checkoutTree), undefined, "no such link: the commit is exported as it is");
  });
  test("rule 1: a link that ends at a guarded regular file of the tree is kept as a link (CLAUDE.md -> AGENTS.md), through chains and parents that are links", async () => {
    const sha = await fx.commit({
      "CLAUDE.md": ["120000", "AGENTS.md"], ".claude/b.md": ["120000", "../AGENTS.md"], ".claude/c.md": ["120000", "b.md"],
      ".claude/skills": ["120000", "real"], ".claude/real/a.md": "x\n", ".claude/viaparent.md": ["120000", "skills/a.md"],
    });
    const g = await planGraderFiles({ project: fx.project, sha });
    assert.deepEqual([...g.guardedLinks.keys()].sort(), [".claude/b.md", ".claude/c.md", ".claude/skills", ".claude/viaparent.md", "CLAUDE.md"]);
    assert.equal(g.guardedLinks.get("CLAUDE.md"), b64("AGENTS.md"));
    assert.equal(g.absent.size, 0);
    assert.ok(g.paths.includes("AGENTS.md") && g.paths.includes(".claude/real/a.md") && !g.paths.includes("CLAUDE.md"));
  });
  test("rule 1: the hop limit is 16 links; 16 pass and 17 are a loop", async () => {
    const chain = (n: number): Record<string, [string, string]> => ({
      ...Object.fromEntries(Array.from({ length: n }, (_, i) => [`.claude/c${i}`, ["120000", i === n - 1 ? "../AGENTS.md" : `c${i + 1}`] as [string, string]])),
    });
    assert.ok((await planGraderFiles({ project: fx.project, sha: await fx.commit(chain(17)) })).guardedLinks.has(".claude/c0"), "c0 meets 16 more links");
    await refused(await fx.commit(chain(18)), /loops/, "17 hops");
  });
  test("rule 3: a link inside the repository that ends at something not guarded, missing, a submodule, a loop or the root is refused with its reason", async () => {
    const cases: Array<[Record<string, string | [string, string]>, RegExp]> = [
      [{ "tsconfig.json": ["120000", "docs/readme.md"], "docs/readme.md": "x\n" }, /not guarded/],
      [{ "tsconfig.json": ["120000", "nothing.json"] }, /does not exist/],
      [{ "tsconfig.json": ["120000", ".claude/sub"], ".claude/sub": ["160000", "a".repeat(40)] }, /submodule|not a regular file/],
      [{ ".claude/l1": ["120000", "l2"], ".claude/l2": ["120000", "l1"] }, /loops/],
      [{ "tsconfig.json": ["120000", "."] }, /root of the repository/],
      [{ "tsconfig.json": ["120000", "src"], "src/a.ts": "x\n" }, /directory that holds an entry that is not a guarded regular file: "src\/a\.ts"/],
      [{ ".claude/d": ["120000", "real"], ".claude/real/ok.md": "x\n", ".claude/real/inner": ["120000", "../../AGENTS.md"] }, /directory that holds an entry that is not a guarded regular file: ".claude\/real\/inner"/],
    ];
    for (const [files, re] of cases) await refused(await fx.commit(files), re, JSON.stringify(Object.keys(files)));
  });
  test("a manifest that is a symlink out of the repository is refused (a missing manifest changes what is installed); one that ends at a guarded file is kept", async () => {
    await refused(await fx.commit({ "package.json": ["120000", "/etc/hostname"] }), /manifest that is a symlink out of the repository/, "out");
    assert.ok((await planGraderFiles({ project: fx.project, sha: await fx.commit({ "package.json": ["120000", ".kiln/checks.json"] }) })).guardedLinks.has("package.json"));
  });
  test("a guarded name that cannot be mounted (comma, quote, newline) refuses the head", async () => {
    for (const name of [".claude/a,b.md", '.claude/a"b.md', ".claude/a\nb.md", ".claude/a\rb.md"]) {
      const sha = await fx.commit({ [name]: "x\n" });
      await assert.rejects(planGraderFiles({ project: fx.project, sha }), (err: unknown) => err instanceof ExportRejectedError && /cannot be mounted/.test(err.message), JSON.stringify(name));
    }
  });
  // L91: every character of the class, and the clamp below, has a test that only it can turn red.
  test("UNMOUNTABLE has each character of its class, and only those (NUL cannot be committed to git, so it is tested on the pattern)", () => {
    for (const c of [",", '"', "\n", "\r", "\0"]) assert.ok(UNMOUNTABLE.test(`a${c}b`), JSON.stringify(c));
    for (const c of ["a", " ", "'", ";", "=", "\t", "/", "-", "\u00e9"]) assert.ok(!UNMOUNTABLE.test(`a${c}b`), JSON.stringify(c));
  });
  test("assertGuardedOutside refuses a guarded path inside an emptied path, and not a sibling that shares the prefix", () => {
    assert.throws(() => assertGuardedOutside(["node_modules/x/package.json"], ["node_modules"], "dependency path"), (err: unknown) => err instanceof ExportRejectedError && /inside dependency path "node_modules"/.test(err.message));
    assert.throws(() => assertGuardedOutside(["out"], ["out"], "writable path"), ExportRejectedError);
    assert.doesNotThrow(() => assertGuardedOutside(["node_modules2/package.json", "package.json"], ["node_modules"], "dependency path"));
  });
  test("assertChainOutside refuses a chain that goes through an emptied path, through a path inside it, or through a path ABOVE it; a sibling with the same prefix is fine", () => {
    for (const via of [["w"], ["w/cfg/x"], ["a"]]) {
      assert.throws(() => assertChainOutside("l", via, via[0] === "a" ? ["a/b/c"] : ["w"], "writable path"), (err: unknown) => err instanceof ExportRejectedError && /bound through a path that is, or is above, writable path/.test(err.message), via.join());
    }
    assert.doesNotThrow(() => assertChainOutside("l", ["w2", "w2/x", "ab", "a/bc"], ["w", "a/b"], "writable path"));
    assert.doesNotThrow(() => assertChainOutside("l", [], ["w"], "writable path"));
  });
  test("a path with a backslash is refused, never read as unguarded", async () => {
    const sha = await fx.commit({ "a\\b.txt": "x\n" });
    await assert.rejects(planGraderFiles({ project: fx.project, sha }), (err: unknown) => err instanceof ExportRejectedError && /matcher cannot read/.test(err.message));
  });
  test("the cap on guardrail files: exactly the cap is accepted, one more is refused, and a caller cannot raise it", async () => {
    const n = (await planGraderFiles({ project: fx.project, sha: fx.sha })).paths.length;
    assert.equal((await planGraderFiles({ project: fx.project, sha: fx.sha, maxFiles: n })).paths.length, n);
    await assert.rejects(planGraderFiles({ project: fx.project, sha: fx.sha, maxFiles: n - 1 }), (err: unknown) => err instanceof ExportRejectedError && /more than the/.test(err.message));
    assert.equal(MAX_GUARDED_FILES, 2048);
    assert.equal((await planGraderFiles({ project: fx.project, sha: fx.sha, maxFiles: 10 ** 9 })).paths.length, n, "a higher value is capped at MAX_GUARDED_FILES, which this commit is under");
  });
  test("a commit above the cap is refused with the default cap and with a caller value far above it (the clamp)", async () => {
    // One blob shared by 2049 names, built with git plumbing: 2049 hash-object calls would take a minute and a half.
    const git = (args: string[], input?: string): string => execFileSync("git", ["--git-dir", fx.project.engineGit, ...args], { encoding: "utf8", input }).trim();
    const blob = git(["hash-object", "-w", "--stdin"], "x\n");
    const bulk = git(["mktree"], Array.from({ length: MAX_GUARDED_FILES + 1 }, (_, i) => `100644 blob ${blob}\tf${i}.txt\n`).join(""));
    const root = git(["mktree"], `${git(["ls-tree", fx.sha])}\n040000 tree ${bulk}\tbulk\n`);
    const sha = git(["-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", root, "-p", fx.sha, "-m", "bulk"]);
    for (const maxFiles of [undefined, 10 ** 9]) {
      await assert.rejects(planGraderFiles({ project: fx.project, sha, projectGuardrails: ["bulk/**"], ...(maxFiles === undefined ? {} : { maxFiles }) }), (err: unknown) => err instanceof ExportRejectedError && /more than the 2048/.test(err.message), String(maxFiles));
    }
  });
  test("a malformed project list in the commit, or one that is not a regular file, is a policy verdict, not a pass and not infra", async () => {
    const bad = await fx.commit({ ".kiln/guardrail-paths": "!negated\n" });
    await assert.rejects(planGraderFiles({ project: fx.project, sha: bad }), (err: unknown) => err instanceof ExportRejectedError && classifyVerifyError(err) === "policy");
    const link = await fx.commit({ ".kiln/guardrail-paths": ["120000", "/etc/passwd"] });
    await assert.rejects(planGraderFiles({ project: fx.project, sha: link }), (err: unknown) => err instanceof GraderError && err.code === "invalid_guardrail_list" && classifyVerifyError(err) === "policy");
  });
});

describe("symlink targets of the whole tree (L86, L87)", () => {
  const b64 = (t: string): string => Buffer.from(t).toString("base64");
  test("every symlink of the tree has its target recorded, the unguarded ones too; the middle link of a chain is in chains; a graded-as-absent link is in neither", async () => {
    const sha = await fx.commit({
      ".eslintrc.json": ["120000", "cfg/.eslintrc.json"], "cfg": ["120000", "real"], "real/.eslintrc.json": "{}\n", "src/plain": ["120000", "../docs/readme.md"], "docs/readme.md": "x\n", "tsconfig.json": ["120000", "/etc/passwd"],
    });
    const g = await planGraderFiles({ project: fx.project, sha });
    assert.equal(g.linkTargets.get("cfg"), b64("real"));
    assert.equal(g.linkTargets.get("src/plain"), b64("../docs/readme.md"));
    assert.equal(g.linkTargets.get(".eslintrc.json"), b64("cfg/.eslintrc.json"));
    assert.ok(!g.linkTargets.has("tsconfig.json"), "graded as absent: it is not in the checkout");
    assert.deepEqual([...(g.chains.get(".eslintrc.json") ?? [])].sort(), ["cfg", "real", "real/.eslintrc.json"]);
    assert.equal(g.chains.has("tsconfig.json"), false);
    assert.deepEqual(g.sealedDirs, []);
  });
  test("a note shows at most 40 characters of a name and of a target and at most 44 of the escaped form (a control character is six), cut with an ellipsis (literal numbers)", async () => {
    const plain = await planGraderFiles({ project: fx.project, sha: await fx.commit({ [`.claude/${"a".repeat(80)}.md`]: ["120000", `/${"b".repeat(80)}`] }) });
    assert.equal(plain.notes[0], `graded as absent: "${".claude/".concat("a".repeat(32))}" -> "${"/".concat("b".repeat(39))}"`);
    const ctl = await planGraderFiles({ project: fx.project, sha: await fx.commit({ [`.claude/${"\u0001".repeat(60)}.md`]: ["120000", `/${"\u0001".repeat(60)}`] }) });
    const [, name, target] = /^graded as absent: (.*) -> (.*)$/.exec(ctl.notes[0]!)!;
    for (const shown of [name!, target!]) {
      assert.equal(shown.length, 44, shown);
      assert.ok(shown.endsWith("\u2026") && shown.includes("\\u0001"), shown);
    }
  });
  test("a link to a directory of guarded files seals that directory", async () => {
    const sha = await fx.commit({ ".claude/skills": ["120000", "real"], ".claude/real/a.md": "x\n" });
    assert.deepEqual((await planGraderFiles({ project: fx.project, sha })).sealedDirs, [".claude/real"]);
  });
  test("a symlink target that is not UTF-8, holds a NUL, is empty or is over the limit is a refusal of the head (policy), at a guarded name and at an unguarded one; the limit is exactly 4096 bytes", async () => {
    assert.equal(MAX_LINK_TARGET_BYTES, 4096);
    const bad: Array<[string, Buffer, RegExp]> = [
      ["not utf8", Buffer.from([0x66, 0xff, 0xfe]), /not valid UTF-8/], ["nul", Buffer.from("a\0b"), /NUL/], ["empty", Buffer.alloc(0), /empty/], ["long", Buffer.alloc(4097, "a"), /4097 bytes, more than 4096/],
    ];
    for (const name of ["zz-unguarded", ".eslintrc.json"]) {
      for (const [label, bytes, re] of bad) {
        const sha = fx.commitLinks({ [name]: bytes });
        await assert.rejects(planGraderFiles({ project: fx.project, sha }), (err: unknown) => err instanceof ExportRejectedError && re.test(err.message) && classifyVerifyError(err) === "policy", `${name} ${label}`);
      }
    }
    const longest = Buffer.alloc(4096, "a");
    assert.ok((await planGraderFiles({ project: fx.project, sha: fx.commitLinks({ "zz-unguarded": longest }) })).linkTargets.has("zz-unguarded"), "4096 bytes at an unguarded name is accepted");
    await assert.rejects(planGraderFiles({ project: fx.project, sha: fx.commitLinks({ ".eslintrc.json": longest }) }), /does not exist/, "at a guarded name it is judged by where it ends, not by its length");
  });
  test("more symlinks than MAX_LINKS is a refusal of the head", async () => {
    const git = (args: string[], input?: string): string => execFileSync("git", ["--git-dir", fx.project.engineGit, ...args], { encoding: "utf8", input }).trim();
    const blob = git(["hash-object", "-w", "--stdin"], "x");
    const mk = (n: number): string => {
      const bulk = git(["mktree"], Array.from({ length: n }, (_, i) => `120000 blob ${blob}\tl${i}\n`).join(""));
      const root = git(["mktree"], `${git(["ls-tree", fx.sha])}\n040000 tree ${bulk}\tmany\n`);
      return git(["-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", root, "-p", fx.sha, "-m", "many"]);
    };
    assert.equal(MAX_LINKS, 20_000);
    await assert.rejects(planGraderFiles({ project: fx.project, sha: mk(MAX_LINKS + 1) }), (err: unknown) => err instanceof ExportRejectedError && /20001 symlinks, more than the 20000/.test(err.message));
    assert.equal((await planGraderFiles({ project: fx.project, sha: mk(MAX_LINKS) })).linkTargets.size, MAX_LINKS);
  });
});

describe("error classes (L11, L38)", () => {
  test("every code of errors.ts is classified and the list has no stale code; each pinned", async () => {
    const src = await readFile(new URL("./errors.ts", import.meta.url), "utf8");
    const codes = [...src.matchAll(/super\(\s*"([A-Z_]+)"/g)].map((m) => m[1] ?? "");
    assert.deepEqual(Object.keys(VERIFY_ERROR_CLASS).sort(), [...codes].sort());
    assert.deepEqual({ ...VERIFY_ERROR_CLASS }, { INVALID_INPUT: "config", EXPORT_REJECTED: "policy", VERIFY_INFRA: "infra" });
  });
  test("classifyVerifyError reads the class of the module, of the workspace and of the grader, and treats the unknown as infra", () => {
    assert.equal(classifyVerifyError(new VerifyInputError("x")), "config");
    assert.equal(classifyVerifyError(new ExportRejectedError("x")), "policy");
    assert.equal(classifyVerifyError(new VerifyInfraError("s", "id", new Error("x"))), "infra");
    assert.equal(classifyVerifyError(new InvalidSpecError("x")), "config");
    assert.equal(classifyVerifyError(new DbError("x")), "infra");
    assert.equal(classifyVerifyError(new SlotCreateError("x", false)), "infra");
    assert.equal(classifyVerifyError(new GraderError("invalid_path", "x")), "policy");
    assert.equal(classifyVerifyError(new GraderError("git_failed", "x")), "infra");
    assert.equal(classifyVerifyError(new ContractError("invalid_glob", [])), "config");
    assert.equal(classifyVerifyError(new Error("who knows")), "infra");
    assert.equal(classifyVerifyError("a string"), "infra");
  });
  test("toVerifyError turns each class into the matching error: a config mistake is never infra, and a policy verdict is never infra", () => {
    assert.ok(toVerifyError("db", "id", new InvalidSpecError("slot has no database")) instanceof VerifyInputError);
    assert.ok(toVerifyError("db", "id", new DbError("down")) instanceof VerifyInfraError);
    assert.ok(toVerifyError("export", "id", new GraderError("path_conflict", "x")) instanceof ExportRejectedError);
    assert.ok(toVerifyError("x", "id", new TypeError("bug")) instanceof VerifyInfraError);
    const own = new VerifyInputError("keep");
    assert.equal(toVerifyError("x", "id", own), own);
  });
});
