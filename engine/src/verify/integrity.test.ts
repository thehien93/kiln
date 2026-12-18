import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { KIT_DIR, compileGlobSet, loadGuardrailPaths } from "../guardrails/index.ts";
import { judgeListing, parseIntegrityOutput, show } from "./integrity.ts";
import type { IntegrityPlan, Listed } from "./integrity.ts";
import { VERIFY_IMAGE_DIR } from "./image.ts";
const { isHeadFault } = (await import(join(VERIFY_IMAGE_DIR, "kiln-integrity-faults.mjs"))) as { isHeadFault: (c: unknown) => boolean };

const HELPER = join(VERIFY_IMAGE_DIR, "kiln-integrity.mjs");
const b64 = (s: string | Buffer): string => Buffer.from(s).toString("base64");
const globs = compileGlobSet([...(await loadGuardrailPaths(KIT_DIR))]);
const plan = (over: Partial<IntegrityPlan> = {}): IntegrityPlan => ({ globs, expected: new Set(["scripts/verify", "package.json"]), symlinks: new Set(["docs/link"]), dependencyPaths: ["node_modules"], writablePaths: ["test-results"], ...over });
const listed = (entries: Listed["entries"] = [], flagged: Listed["flagged"] = []): Listed => ({ entries, flagged, count: entries.length });
const e = (path: string | undefined, type = "f"): Listed["entries"][number] => ({ path, type });

describe("judgeListing: each rule has a case that only that rule flags (L59)", () => {
  test("an intact listing has no problem, including expected guarded files, a graded symlink and a symlink inside writable_paths", () => {
    const l = listed([e("scripts/verify"), e("package.json"), e("src/a.ts"), e("docs/link", "l"), e("test-results/x", "l"), e("test-results/pipe", "o"), e("test-results/.git", "d")]);
    assert.deepEqual(judgeListing(l, plan()), []);
  });
  test("rule extra-guarded-file: a new config file that matches a guardrail glob", () => {
    const p = judgeListing(listed([e(".eslintrc.json")]), plan());
    assert.equal(p.length, 1);
    assert.match(p[0]!, /matches a guardrail glob/);
  });
  test("rule extra-guarded-file: also a manifest that the graded version does not have, and a guarded file inside writable_paths", () => {
    assert.equal(judgeListing(listed([e("packages/a/package.json")]), plan()).length, 1);
    assert.equal(judgeListing(listed([e("test-results/tsconfig.json")]), plan()).length, 1);
  });
  test("rule extra-guarded-file: a symlink or a FIFO at a guarded name is flagged, as that rule and not as a link or special file", () => {
    for (const type of ["l", "o"]) {
      const p = judgeListing(listed([e("tsconfig.json", type)]), plan({ symlinks: new Set(["tsconfig.json"]) }));
      assert.equal(p.length, 1, type);
      assert.match(p[0]!, /matches a guardrail glob/);
    }
  });
  test("rule special-file: a FIFO, device or socket outside writable_paths", () => {
    const p = judgeListing(listed([e("build/pipe", "o")]), plan());
    assert.equal(p.length, 1);
    assert.match(p[0]!, /special file/);
  });
  test("rule new-symlink: a link that the graded tree does not have, outside writable_paths", () => {
    const p = judgeListing(listed([e("build/link", "l")]), plan());
    assert.equal(p.length, 1);
    assert.match(p[0]!, /symlink that the graded tree does not have/);
  });
  test("rule dot-git: a .git directory or file outside writable_paths, in any case", () => {
    for (const name of ["sub/.git", ".GIT", "a/.Git/config"]) assert.equal(judgeListing(listed([e(name, name.endsWith("config") ? "f" : "d")]), plan()).length, 1, name);
  });
  test("rule utf8-name: a name that is not UTF-8 cannot be matched, so it is a problem", () => {
    const p = judgeListing(listed([e(undefined)]), plan());
    assert.equal(p.length, 1);
    assert.match(p[0]!, /not valid UTF-8/);
  });
  test("rule matcher-refuses: a name the glob matcher refuses (backslash) is a problem, never unguarded", () => {
    const p = judgeListing(listed([e("a\\b.txt")]), plan());
    assert.equal(p.length, 1);
    assert.match(p[0]!, /matcher refuses/);
  });
  test("rule flagged: a record X of the helper (changed guardrail file, bad dependency path, unreadable dir) is a problem", () => {
    const p = judgeListing(listed([], [{ path: "scripts/verify", reason: "content" }, { path: "node_modules", reason: "depnotdir" }]), plan());
    assert.equal(p.length, 2);
    assert.match(p[0]!, /scripts\/verify.*content/);
  });
});

test("L67: a name shown in a problem is one line and cannot look like another name", () => {
  assert.equal(show("a\nb"), '"a\\nb"');
  for (const c of ["\u2028", "\u2029", "\u0085", "\u202e", "\u200b", "\x1b", "\u007f"]) {
    const out = show(`x${c}y`);
    assert.ok(!out.includes(c) && /\\u[0-9a-f]{4}/.test(out), JSON.stringify(c));
  }
  assert.ok(!judgeListing(listed([e("tsconfig.json\u2028x", "l")]), plan()).join("").includes("\u2028"));
});

test("L7: a file system error that a hostile tree can cause is a fail of the head; every other code (EIO, EMFILE, ENOSPC, EROFS, ENOMEM, none) is the machine and exits 4", () => {
  for (const c of ["EACCES", "EPERM", "ENAMETOOLONG", "ELOOP", "ENOTDIR", "ENOENT", "EISDIR"]) assert.equal(isHeadFault(c), true, c);
  for (const c of ["EIO", "EMFILE", "ENFILE", "ENOSPC", "EROFS", "ENOMEM", "EBUSY", "EAGAIN", "ETIMEDOUT", undefined, 13, ""]) assert.equal(isHeadFault(c), false, String(c));
});

describe("parseIntegrityOutput: anything it does not recognise throws", () => {
  const ok = `E ${b64("a.txt")} f 644 1 3\nX ${b64("scripts/verify")} mode\nEND 1\n`;
  test("a good output is read, with the names decoded as UTF-8 and a bad name kept as undefined", () => {
    const r = parseIntegrityOutput(Buffer.from(`E ${b64("é/ü.txt")} f 644 1 3\nE ${b64(Buffer.from([0xff, 0xfe]))} f 644 1 3\nEND 2\n`));
    assert.deepEqual(r.entries.map((x) => x.path), ["é/ü.txt", undefined]);
    assert.equal(parseIntegrityOutput(Buffer.from(ok)).flagged[0]!.reason, "mode");
  });
  const bad: Array<[string, string]> = [
    ["no END", `E ${b64("a")} f 644 1 3\n`], ["END count differs", `E ${b64("a")} f 644 1 3\nEND 2\n`], ["no trailing newline", "END 0"],
    ["unknown record", `Z ${b64("a")} f\nEND 0\n`], ["unknown type", `E ${b64("a")} s 644 1 3\nEND 1\n`], ["bad mode", `E ${b64("a")} f 9 1 3\nEND 1\n`],
    ["path not base64", "E a/b f 644 1 3\nEND 1\n"], ["record after END", `END 0\nE ${b64("a")} f 644 1 3\n`], ["two END", "END 0\nEND 0\n"], ["extra field", `E ${b64("a")} f 644 1 3 x\nEND 1\n`],
    ["bad reason", `X ${b64("a")} Bad Reason\nEND 0\n`], ["empty output", ""],
  ];
  for (const [name, out] of bad) test(`rejects: ${name}`, () => assert.throws(() => parseIntegrityOutput(Buffer.from(out)), /integrity helper/));
});

describe("kiln-integrity.mjs on a real directory (no Docker)", () => {
  let root: string;
  before(() => { root = mkdtempSync(join(tmpdir(), "kiln-integrity-")); });
  after(() => { spawnSync("chmod", ["-R", "u+rwx", root]); spawnSync("rm", ["-rf", root]); });

  function pair(name: string, setup: (co: string, gr: string) => void): { out: string; status: number | null } {
    const base = join(root, name);
    const [co, gr] = [join(base, "co"), join(base, "gr")];
    for (const d of [co, gr]) mkdirSync(d, { recursive: true });
    writeFileSync(join(gr, "verify"), "base\n", { mode: 0o755 });
    writeFileSync(join(co, "verify"), "base\n", { mode: 0o755 });
    chmodSync(join(co, "verify"), 0o755);
    chmodSync(join(gr, "verify"), 0o755);
    setup(co, gr);
    const r = spawnSync(process.execPath, [HELPER, co, gr, "1000", "1000000", "node_modules"], { encoding: "utf8", timeout: 20_000 });
    assert.ok(r.error === undefined, "must not hang");
    return { out: r.stdout, status: r.status };
  }
  const flags = (out: string): string[] => out.split("\n").filter((l) => l.startsWith("X ")).map((l) => `${Buffer.from(l.split(" ")[1]!, "base64")}:${l.split(" ")[2]}`);

  test("an unchanged checkout lists its entries and flags nothing; node_modules is not listed", () => {
    const r = pair("same", (co) => { mkdirSync(join(co, "node_modules/x"), { recursive: true }); writeFileSync(join(co, "node_modules/x/tsconfig.json"), "{}"); });
    assert.equal(r.status, 0);
    assert.deepEqual(flags(r.out), []);
    assert.ok(!r.out.includes(b64("node_modules/x")), "nothing below a dependency path is listed");
    assert.ok(r.out.includes(`E ${b64("verify")} f 755 1 5`));
  });
  test("changed bytes of the same size, a changed mode, a missing file, a hard link, a symlink and a FIFO in its place are each flagged with their own reason", () => {
    const cases: Array<[string, (co: string) => void, string]> = [
      ["content", (co) => writeFileSync(join(co, "verify"), "evil\n", { mode: 0o755 }), "verify:content"],
      ["size", (co) => writeFileSync(join(co, "verify"), "base\nmore\n", { mode: 0o755 }), "verify:size"],
      ["mode", (co) => chmodSync(join(co, "verify"), 0o700), "verify:mode"],
      ["missing", (co) => spawnSync("rm", [join(co, "verify")]), "verify:missing"],
      ["nlink", (co) => linkSync(join(co, "verify"), join(co, "alias")), "verify:nlink"],
      ["symlink", (co) => { spawnSync("rm", [join(co, "verify")]); symlinkSync("/etc/passwd", join(co, "verify")); }, "verify:notfile"],
      ["fifo", (co) => { spawnSync("rm", [join(co, "verify")]); execFileSync("mkfifo", [join(co, "verify")]); }, "verify:notfile"],
    ];
    for (const [name, setup, want] of cases) assert.ok(flags(pair(`c-${name}`, (co) => setup(co)).out).includes(want), name);
  });
  test("a guardrail file below a symlinked or replaced directory is flagged, and the link is never followed", () => {
    const r = pair("parent", (co, gr) => {
      mkdirSync(join(gr, "d")); writeFileSync(join(gr, "d/f"), "x");
      mkdirSync(join(co, "elsewhere")); writeFileSync(join(co, "elsewhere/f"), "x"); symlinkSync("elsewhere", join(co, "d"));
    });
    assert.ok(flags(r.out).includes("d/f:parent"));
  });
  test("a dependency path that is a symlink or a file is flagged and not skipped; a missing one is fine", () => {
    assert.ok(flags(pair("dep-link", (co) => symlinkSync("/etc", join(co, "node_modules"))).out).includes("node_modules:depnotdir"));
    assert.ok(flags(pair("dep-file", (co) => writeFileSync(join(co, "node_modules"), "x")).out).includes("node_modules:depnotdir"));
    assert.deepEqual(flags(pair("dep-none", () => {}).out), []);
  });
  test("an unreadable directory is flagged", () => {
    const r = pair("unreadable", (co) => { mkdirSync(join(co, "locked")); chmodSync(join(co, "locked"), 0o000); });
    assert.ok(flags(r.out).some((f) => f.startsWith("locked:unreadable")));
  });
  test("more entries than the limit exits 20; more output than the limit exits 21", () => {
    const base = join(root, "limits");
    const [co, gr] = [join(base, "co"), join(base, "gr")];
    mkdirSync(co, { recursive: true }); mkdirSync(gr, { recursive: true });
    for (let i = 0; i < 5; i++) writeFileSync(join(co, `f${i}`.padEnd(200, "n")), "x");
    assert.equal(spawnSync(process.execPath, [HELPER, co, gr, "4", "1000000"]).status, 20);
    assert.equal(spawnSync(process.execPath, [HELPER, co, gr, "100", "1024"]).status, 21);
    assert.equal(spawnSync(process.execPath, [HELPER, co, gr, "5", "100000"]).status, 0, "exactly the entry limit is fine");
  });
  test("a grader volume that holds a link is an infrastructure error (exit 2), and bad usage too", () => {
    const base = join(root, "badgrader");
    const [co, gr] = [join(base, "co"), join(base, "gr")];
    mkdirSync(co, { recursive: true }); mkdirSync(gr, { recursive: true });
    symlinkSync("x", join(gr, "l"));
    assert.equal(spawnSync(process.execPath, [HELPER, co, gr, "10", "100000"]).status, 2);
    assert.equal(spawnSync(process.execPath, [HELPER, co]).status, 2);
  });
});
