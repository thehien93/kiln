import assert from "node:assert/strict";
import { test } from "node:test";
import { GitError } from "./errors.ts";
import { runGit } from "./run.ts";
import { assertBaseBranch, assertBranchName, assertRefName, assertRemoteUrl, assertSha, assertTreePath } from "./validate.ts";

const rejects = (fn: () => unknown): void =>
  assert.throws(fn, (e: unknown) => e instanceof GitError && e.code === "INVALID_ARGUMENT");

test("git version used by this run", async () => {
  const v = (await runGit(["--version"], { cwd: process.cwd() })).stdout.toString().trim();
  console.log(`# ${v}`);
  assert.match(v, /^git version /);
});

test("refs: odd names and names starting with a dash are rejected", () => {
  const bad = [
    "", "-x", "--upload-pack=evil", "-", "refs/heads/-x/..", "a..b", "a b", "a\nb", "a\0b", "a~1", "a^", "a:b",
    "a?", "a*", "a[", "a\\b", "a@{u}", "/a", "a/", "a//b", ".a", "a/.b", "a.lock", "a.lock/b", "a.", "é", "HEAD",
    "refs/heads/main", "x".repeat(300),
  ];
  for (const name of bad) rejects(() => assertBranchName(name));
  for (const name of ["main", "kiln/T-12", "kiln-grade/T-1-v2", "release/1.2.3"]) {
    assert.equal(assertBranchName(name), name);
  }
  rejects(() => assertRefName("-refs/heads/x"));
  assert.equal(assertRefName("refs/heads/kiln/T-1"), "refs/heads/kiln/T-1");
  rejects(() => assertBranchName(undefined));
});

test("everything the ref validator accepts is also accepted by git check-ref-format", async () => {
  const names = ["main", "a/b", "a.b", "a-b_c", "x/y.z/w", "a1/2b", "v1.0"];
  for (const n of names) {
    assertBranchName(n);
    await runGit(["check-ref-format", `refs/heads/${n}`], { cwd: process.cwd() });
  }
});

test("shas: only full lowercase 40-hex", () => {
  const ok = "0123456789abcdef0123456789abcdef01234567";
  assert.equal(assertSha(ok), ok);
  for (const s of ["", "abc", ok.toUpperCase(), `${ok}0`, "HEAD", "main^{commit}", `-${ok.slice(1)}`, `${ok}\n`]) {
    rejects(() => assertSha(s));
  }
});

test("remote urls: credentials, ext transport and dashes are rejected", () => {
  for (const u of ["", "-oProxyCommand=x", "ext::sh -c id", "http://h/x", "git://h/x", "https://u:p@h/x", "https://u@h/x", "git@h:x/y", "rel/path", "/a\nb",
    "ssh://-oProxyCommand=evil/x", "ssh://-u@host/x", "ssh://git@-host/x", "ssh://-host/x", "https://-h/x", "https:///x", "ssh://ho%2dst/x"]) {
    rejects(() => assertRemoteUrl(u));
  }
  for (const u of ["/tmp/repo.git", "file:///tmp/r", "https://github.com/o/r.git", "ssh://git@github.com/o/r.git"]) {
    assert.equal(assertRemoteUrl(u), u);
  }
});

test("tree paths: no traversal, absolute or NUL", () => {
  for (const p of ["", "/a", "a/", "../a", "a/../b", "./a", "a//b", "a\0b"]) rejects(() => assertTreePath(p));
  for (const p of ["a", "dir/file.txt", "-dash", "with space/new\nline"]) assert.equal(assertTreePath(p), p);
});

test("base branch may not live in an engine-owned namespace", () => {
  for (const n of ["kiln", "kiln/x", "kiln-grade", "kiln-grade/T-1", "-x", "a..b"]) rejects(() => assertBaseBranch(n));
  for (const n of ["main", "kilns", "release/kiln"]) assert.equal(assertBaseBranch(n), n);
});
