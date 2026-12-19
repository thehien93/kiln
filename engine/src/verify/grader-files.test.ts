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
import { MAX_GUARDED_FILES, UNMOUNTABLE, assertGuardedOutside, isInertLinkTarget, planGraderFiles } from "./grader-files.ts";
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
    assert.ok((await planGraderFiles({ project: fx.project, sha: ok })).symlinks.has("docs/link"));
    for (const [name, tuple] of [["tsconfig.json", ["120000", "/tmp/x"]], [".eslintrc.json", ["120000", "src/real.json"]], ["babel.config.js", ["120000", ""]], ["jest.config.js", ["160000", "a".repeat(40)]]] as const) {
      const sha = await fx.commit({ [name]: [...tuple] });
      await assert.rejects(planGraderFiles({ project: fx.project, sha }), (err: unknown) => err instanceof ExportRejectedError && /not a regular file/.test(err.message), name);
    }
  });
  test("a guardrail-named symlink with an inert target (a host path, the read-only image) is kept, not mounted; into a writable place it refuses the head", async () => {
    const sha = await fx.commit({ ".kiln/verify.json": ["120000", "/host/secret"], "tsconfig.json": ["120000", "/etc/passwd"] });
    const g = await planGraderFiles({ project: fx.project, sha });
    assert.deepEqual([...g.guardedLinks], [[".kiln/verify.json", Buffer.from("/host/secret").toString("base64")], ["tsconfig.json", Buffer.from("/etc/passwd").toString("base64")]]);
    assert.ok(!g.paths.includes(".kiln/verify.json") && !g.mounts.includes(".kiln/verify.json"));
  });
  test("isInertLinkTarget: each writable root, a relative target that stays in the checkout, escapes by .., the root itself and the empty target", () => {
    for (const t of ["/checkout/a", "/grader/a", "/evidence/x", "/tmp/x", "/home/kiln/x", "/dev/shm/x", "/proc/self/x", "/sys/x", "/run/x", "/mnt/x", "/var/tmp/x", "/tmp", "/", "", "a.json", "../a.json", "../../../tmp/x", "/etc/../tmp/x"]) assert.equal(isInertLinkTarget("sub/l", t), false, t);
    for (const t of ["/etc/passwd", "/host/secret", "/usr/lib/x", "../../../etc/passwd", "/var/log/x", "/tmpx/y"]) assert.equal(isInertLinkTarget("sub/l", t), true, t);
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
