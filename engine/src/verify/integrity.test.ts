import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, closeSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { KIT_DIR, compileGlobSet, loadGuardrailPaths } from "../guardrails/index.ts";
import { INTEGRITY_LIMITS, judgeListing, parseIntegrityOutput, runIntegrity, show } from "./integrity.ts";
import type { IntegrityLimits, IntegrityPlan, Listed } from "./integrity.ts";
import { KERNEL_KILL_ATTEMPTS } from "./docker-run.ts";
import type { RunCtx } from "./docker-run.ts";
import { VERIFY_IMAGE_DIR } from "./image.ts";
const { isHeadFault } = (await import(join(VERIFY_IMAGE_DIR, "kiln-integrity-faults.mjs"))) as { isHeadFault: (c: unknown) => boolean };

const HELPER = join(VERIFY_IMAGE_DIR, "kiln-integrity.mjs");
const b64 = (s: string | Buffer): string => Buffer.from(s).toString("base64");
const globs = compileGlobSet([...(await loadGuardrailPaths(KIT_DIR))]);
const plan = (over: Partial<IntegrityPlan> = {}): IntegrityPlan => ({ globs, expected: new Set(["scripts/verify", "package.json"]), linkTargets: new Map(), sealedDirs: [], guardedLinks: new Map([[".kiln/verify.json", b64("../AGENTS.md")]]), absent: new Set(["babel.config.js"]), dependencyPaths: ["node_modules"], writablePaths: ["test-results"], ...over });
const CAUSE_NLINK = /^"vendor\/alpha\/package\.json": nlink \(the file has a second hard link; pnpm makes one for a "file:" directory dependency, so use a "link:" or workspace dependency instead; a hard link to a guarded file is refused whatever made it\)$/;
const listed = (entries: Listed["entries"] = [], flagged: Listed["flagged"] = [], links: Listed["links"] = new Map()): Listed => ({ entries, flagged, count: entries.length, links, linkFaults: [] });
const e = (path: string | undefined, type = "f"): Listed["entries"][number] => ({ path, type });

describe("judgeListing: each rule has a case that only that rule flags (L59)", () => {
  test("an intact listing has no problem, including expected guarded files, a graded symlink and a symlink inside writable_paths", () => {
    const l = listed([e("scripts/verify"), e("package.json"), e("src/a.ts"), e("docs/link", "l"), e("test-results/x", "l"), e("test-results/pipe", "o"), e("test-results/.git", "d")], [], new Map([["docs/link", b64("readme.md")]]));
    assert.deepEqual(judgeListing(l, plan({ linkTargets: new Map([["docs/link", b64("readme.md")]]) })), []);
  });
  test("rule extra-guarded-file: a new config file that matches a guardrail glob", () => {
    const p = judgeListing(listed([e(".eslintrc.json")]), plan());
    assert.equal(p.length, 1);
    assert.match(p[0]!, /matches a guardrail glob/);
  });
  test("a guardrail-named symlink of the graded tree is kept only with the same target; a changed target, a new one and a file in its place are problems", () => {
    const want = b64("../AGENTS.md");
    assert.deepEqual(judgeListing(listed([e(".kiln/verify.json", "l")], [], new Map([[".kiln/verify.json", want]])), plan({ linkTargets: new Map([[".kiln/verify.json", b64("../AGENTS.md")]]) })), []);
    assert.equal(judgeListing(listed([e(".kiln/verify.json", "l")], [], new Map([[".kiln/verify.json", b64("/tmp/x")]])), plan({ linkTargets: new Map([[".kiln/verify.json", b64("../AGENTS.md")]]) })).length, 1, "re-pointed");
    assert.equal(judgeListing(listed([e(".kiln/verify.json", "l")]), plan({ linkTargets: new Map([[".kiln/verify.json", b64("../AGENTS.md")]]) })).length, 1, "no target reported");
    assert.equal(judgeListing(listed([e(".kiln/verify.json", "f")]), plan({ linkTargets: new Map([[".kiln/verify.json", b64("../AGENTS.md")]]) })).length, 1, "a file in its place");
    assert.equal(judgeListing(listed([e("tsconfig.json", "l")], [], new Map([["tsconfig.json", want]])), plan()).length, 1, "a link the graded tree does not have");
  });
  test("a name graded as absent must not exist, as a file, a link or a directory, and the problem says why; elsewhere nothing changes", () => {
    for (const type of ["f", "l", "d", "o"]) {
      const p = judgeListing(listed([e("babel.config.js", type)]), plan());
      assert.equal(p.length, 1, type);
      assert.match(p[0]!, /graded as absent/);
    }
    assert.deepEqual(judgeListing(listed([e("src/other.ts")]), plan()), []);
  });
  test("a problem under a nested node_modules names the fix; the same problem elsewhere does not", () => {
    const hint = /add it to workspace\.dependency_paths/;
    assert.match(judgeListing(listed([e("packages/a/node_modules/x", "l")]), plan())[0]!, hint);
    assert.match(judgeListing(listed([e("packages/a/node_modules/x/tsconfig.json")]), plan())[0]!, hint);
    assert.doesNotMatch(judgeListing(listed([e("packages/a/lib/x", "l")]), plan())[0]!, hint);
    assert.doesNotMatch(judgeListing(listed([e("src/tsconfig.json")]), plan())[0]!, hint);
  });
  test("rule extra-guarded-file: also a manifest that the graded version does not have, and a guarded file inside writable_paths", () => {
    assert.equal(judgeListing(listed([e("packages/a/package.json")]), plan()).length, 1);
    assert.equal(judgeListing(listed([e("test-results/tsconfig.json")]), plan()).length, 1);
  });
  test("rule extra-guarded-file: a symlink or a FIFO at a guarded name is flagged, as that rule and not as a link or special file", () => {
    for (const type of ["l", "o"]) {
      const p = judgeListing(listed([e("tsconfig.json", type)], [], new Map([["tsconfig.json", b64("x")]])), plan({ linkTargets: new Map([["tsconfig.json", b64("x")]]) }));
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
  test("every symlink keeps exactly its target, guarded or not: the middle link of tsconfig -> cfg/x, cfg -> real is checked (positive control: unchanged is clean)", () => {
    const chain = plan({ expected: new Set(["real/.eslintrc.json"]), guardedLinks: new Map([[".eslintrc.json", b64("cfg/.eslintrc.json")]]), linkTargets: new Map([[".eslintrc.json", b64("cfg/.eslintrc.json")], ["cfg", b64("real")]]) });
    const entries = [e(".eslintrc.json", "l"), e("cfg", "l"), e("real", "d"), e("real/.eslintrc.json")];
    const run = (top: string, middle: string): string[] => judgeListing(listed(entries, [], new Map([[".eslintrc.json", b64(top)], ["cfg", b64(middle)]])), chain);
    assert.deepEqual(run("cfg/.eslintrc.json", "real"), []);
    const moved = run("cfg/.eslintrc.json", "/tmp/x");
    assert.equal(moved.length, 1);
    assert.match(moved[0]!, /"cfg": a symlink that points somewhere else/);
    assert.equal(run("evil/x.json", "real").length, 1, "the guarded link itself re-pointed");
    assert.equal(run("cfg/.eslintrc.json", "real/").length, 1, "even a change of spelling is a change: the bytes are compared");
  });
  test("a link that the listing gives no target for, or two targets, or a target out of place, is a problem and never ignored", () => {
    const missing = judgeListing(listed([e("docs/link", "l")]), plan({ linkTargets: new Map([["docs/link", b64("readme.md")]]) }));
    assert.equal(missing.length, 1);
    assert.match(missing[0]!, /target the listing does not give/);
    const l = parseIntegrityOutput(Buffer.from(`E ${b64("docs/link")} l 777 1 3\nT ${b64("docs/link")} ${b64("readme.md")}\nT ${b64("docs/link")} ${b64("readme.md")}\nEND 1\n`));
    assert.match(judgeListing(l, plan({ linkTargets: new Map([["docs/link", b64("readme.md")]]) }))[0]!, /two targets for one symlink/);
    const stray = parseIntegrityOutput(Buffer.from(`E ${b64("src/a.ts")} f 644 1 3\nT ${b64("src/a.ts")} ${b64("x")}\nEND 1\n`));
    assert.match(judgeListing(stray, plan())[0]!, /does not follow its entry/);
    const other = parseIntegrityOutput(Buffer.from(`E ${b64("docs/link")} l 777 1 3\nE ${b64("src/l")} l 777 1 3\nT ${b64("docs/link")} ${b64("readme.md")}\nEND 2\n`));
    assert.ok(judgeListing(other, plan()).some((m) => /does not follow its entry/.test(m)), "a T that is not right after its own E");
  });
  test("B2: a symlink of the graded tree that is missing, or is now a directory, or (unguarded) a file, is a problem; one inside writable_paths or a dependency path is not looked at; guarded or not", () => {
    const chain = plan({ linkTargets: new Map([["tsconfig.base.json", b64("cfg/x.json")], ["src/plain", b64("../a")], ["test-results/l", b64("x")], ["node_modules/l", b64("x")]]), guardedLinks: new Map([["tsconfig.base.json", b64("cfg/x.json")]]), expected: new Set(["cfg/x.json"]) });
    const links = new Map([["tsconfig.base.json", b64("cfg/x.json")], ["src/plain", b64("../a")]]);
    assert.deepEqual(judgeListing(listed([e("cfg/x.json"), e("tsconfig.base.json", "l"), e("src/plain", "l")], [], links), chain), [], "control: all there");
    const gone = judgeListing(listed([e("cfg/x.json"), e("src/plain", "l")], [], links), chain);
    assert.equal(gone.length, 1);
    assert.match(gone[0]!, /"tsconfig.base.json": a symlink of the graded tree that is missing/);
    assert.match(judgeListing(listed([e("cfg/x.json"), e("tsconfig.base.json", "l")], [], links), chain)[0]!, /"src\/plain": a symlink of the graded tree that is missing/);
    assert.match(judgeListing(listed([e("cfg/x.json"), e("tsconfig.base.json", "d"), e("src/plain", "l")], [], links), chain).join("\n"), /"tsconfig.base.json": a symlink of the graded tree that is now a directory/);
    assert.match(judgeListing(listed([e("cfg/x.json"), e("tsconfig.base.json", "l"), e("src/plain", "f")], [], links), chain).join("\n"), /"src\/plain": a symlink of the graded tree that is now a file/);
  });
  test("a link above a dependency or writable path may be a real directory in the checkout (the engine swaps it itself); a sibling that shares the prefix may not", () => {
    const p = plan({ linkTargets: new Map([["ws/inner", b64("../src")], ["ws2", b64("x")]]), dependencyPaths: ["ws/inner/node_modules"], writablePaths: ["out/deep"] });
    assert.deepEqual(judgeListing(listed([e("ws", "d"), e("ws/inner", "d"), e("ws2", "l")], [], new Map([["ws2", b64("x")]])), p), []);
    const q = plan({ linkTargets: new Map([["wsx", b64("x")]]), dependencyPaths: ["ws"], writablePaths: [] });
    assert.match(judgeListing(listed([e("wsx", "d")]), q).join("\n"), /"wsx": a symlink of the graded tree that is now a directory/);
    const r = plan({ linkTargets: new Map([["ws", b64("x")]]), dependencyPaths: ["wsx/node_modules"], writablePaths: [] });
    assert.match(judgeListing(listed([e("ws", "d")]), r).join("\n"), /"ws": a symlink of the graded tree that is now a directory/, "a name that is only the start of another name is not above it");
  });
  test("a real parent directory of a guarded file replaced by a link is a problem (a link the graded tree does not have), and so is a link kept where the graded tree has a directory", () => {
    const chain = plan({ expected: new Set(["real/.eslintrc.json"]), guardedLinks: new Map(), linkTargets: new Map() });
    const p = judgeListing(listed([e("real", "l"), e("real/.eslintrc.json")], [], new Map([["real", b64("/tmp/x")]])), chain);
    assert.ok(p.some((m) => /"real": a symlink that the graded tree does not have/.test(m)));
  });
  test("a directory that a guardrail link ends at is sealed: an entry that the graded tree does not have is a problem; its files and the directories that hold them are not", () => {
    const sealed = plan({ expected: new Set(["lib/real/a.md", "lib/real/sub/b.md"]), sealedDirs: ["lib/real"], guardedLinks: new Map(), linkTargets: new Map() });
    const ok = [e("lib/real", "d"), e("lib/real/a.md"), e("lib/real/sub", "d"), e("lib/real/sub/b.md")];
    assert.deepEqual(judgeListing(listed(ok), sealed), []);
    for (const extra of [e("lib/real/new.txt"), e("lib/real/emptydir", "d"), e("lib/real/sub/x.txt")]) {
      const p = judgeListing(listed([...ok, extra]), sealed);
      assert.equal(p.length, 1, extra.path);
      assert.match(p[0]!, /directory that a guardrail symlink ends at/);
    }
    assert.deepEqual(judgeListing(listed([e("lib/realx.txt"), e("lib/other.txt")]), sealed), [], "a sibling that shares the prefix is not inside");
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
  test("L77: the output cut off after any line is refused, so a helper that died halfway never reads as a pass", () => {
    const lines = ok.split("\n").slice(0, -1);
    for (let n = 0; n < lines.length; n++) assert.throws(() => parseIntegrityOutput(Buffer.from(lines.slice(0, n).map((l) => `${l}\n`).join(""))), /integrity helper/, `cut after ${n} lines`);
    assert.ok(parseIntegrityOutput(Buffer.from(ok)));
  });
  test("T records give the target of a symlink; a T with a bad path or target is refused", () => {
    const r = parseIntegrityOutput(Buffer.from(`E ${b64("l")} l 777 1 3\nT ${b64("l")} ${b64("/x/y")}\nEND 1\n`));
    assert.equal(r.links.get("l"), b64("/x/y"));
    assert.throws(() => parseIntegrityOutput(Buffer.from(`E ${b64("l")} l 777 1 3\nT ${b64("l")} a/b\nEND 1\n`)), /integrity helper/);
    assert.throws(() => parseIntegrityOutput(Buffer.from(`T ${b64("l")}\nEND 0\n`)), /integrity helper/);
  });
  test("a T record is kept with its own entry, and anything out of place is a linkFault, not an exception", () => {
    const ok = parseIntegrityOutput(Buffer.from(`E ${b64("l")} l 777 1 3\nT ${b64("l")} ${b64("x")}\nEND 1\n`));
    assert.deepEqual(ok.linkFaults, []);
    assert.equal(ok.links.get("l"), b64("x"));
    assert.equal(parseIntegrityOutput(Buffer.from(`E ${b64("l")} l 777 1 3\nEND 1\n`)).links.size, 0);
  });
  test("each of the four types is read", () => {
    for (const t of ["f", "d", "l", "o"]) assert.equal(parseIntegrityOutput(Buffer.from(`E ${b64("a")} ${t} 644 1 3\nEND 1\n`)).entries[0]!.type, t);
  });
  // The base64 pattern allows `=` only at the end, but a pattern that let `=` appear anywhere would change nothing: the
  // round trip (decode, encode, compare) refuses every such text first. An equivalent mutant, so no test can tell the two apart.
  const bad: Array<[string, string]> = [
    ["no END", `E ${b64("a")} f 644 1 3\n`], ["END count differs", `E ${b64("a")} f 644 1 3\nEND 2\n`], ["no trailing newline", "END 0"],
    ["unknown record", `Z ${b64("a")} f\nEND 0\n`], ["unknown type", `E ${b64("a")} s 644 1 3\nEND 1\n`], ["unknown type x", `E ${b64("a")} x 644 1 3\nEND 1\n`], ["two-letter type", `E ${b64("a")} fd 644 1 3\nEND 1\n`], ["bad mode", `E ${b64("a")} f 9 1 3\nEND 1\n`],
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
  test("a symlink is listed with its target, bytes as they are, and the link is not followed", () => {
    const r = pair("targets", (co) => { symlinkSync("/host/secret", join(co, "l1")); symlinkSync(Buffer.from([0x2f, 0xff, 0x41]), join(co, "l2")); });
    assert.ok(r.out.includes(`T ${b64("l1")} ${b64("/host/secret")}`));
    assert.ok(r.out.includes(`T ${b64("l2")} ${b64(Buffer.from([0x2f, 0xff, 0x41]))}`));
  });
  test("the middle link of a chain, re-pointed in a real checkout, is found by the helper and the judge together (and an unchanged one is clean)", () => {
    const run = (name: string, middle: string): string[] => {
      const r = pair(name, (co) => {
        mkdirSync(join(co, "real"));
        writeFileSync(join(co, "real/.eslintrc.json"), "{}\n");
        symlinkSync("real", join(co, "cfg"));
        symlinkSync(middle, join(co, "cfg2"));
        symlinkSync("cfg/.eslintrc.json", join(co, ".eslintrc.json"));
      });
      const chain = plan({ expected: new Set(["verify", "real/.eslintrc.json"]), guardedLinks: new Map([[".eslintrc.json", b64("cfg/.eslintrc.json")]]), linkTargets: new Map([[".eslintrc.json", b64("cfg/.eslintrc.json")], ["cfg", b64("real")], ["cfg2", b64("real")]]), writablePaths: [] });
      return judgeListing(parseIntegrityOutput(Buffer.from(r.out)), chain).filter((m) => !m.includes("verify"));
    };
    assert.deepEqual(run("mid-same", "real"), []);
    const moved = run("mid-moved", "/tmp/x");
    assert.equal(moved.length, 1);
    assert.match(moved[0]!, /"cfg2": a symlink that points somewhere else/);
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
  // L88 (a limit is counted while reading): 30000 names of 200 bytes do not fit in a heap of 8 MB, so a helper that reads the whole
  // directory before it counts dies (exit 134); one that reads entry by entry stops at the limit with exit 20.
  test("a huge flat directory is counted while it is read: the limit is reached with a heap too small to hold the names", () => {
    const base = join(root, "flat");
    const [co, gr] = [join(base, "co"), join(base, "gr")];
    mkdirSync(co, { recursive: true }); mkdirSync(gr, { recursive: true });
    for (let i = 0; i < 30000; i++) closeSync(openSync(join(co, `${"n".repeat(200)}${i}`), "w"));
    const r = spawnSync(process.execPath, ["--max-old-space-size=8", HELPER, co, gr, "1000", "1000000"]);
    assert.equal(r.status, 20, r.stderr.toString().slice(0, 200));
    const emptied = spawnSync(process.execPath, ["--max-old-space-size=8", join(VERIFY_IMAGE_DIR, "kiln-prepare.mjs"), base, "co"]);
    assert.equal(emptied.status, 0, emptied.stderr.toString().slice(0, 200));
    assert.deepEqual(readdirSync(co), [], "the directory was emptied by a process that never held its names");
  });
});

describe("runIntegrity: what a helper that dies on the head's tree means (a fake docker, so the decision does not depend on the host)", () => {
  let dir: string;
  let bin: string;
  // `start -a` of the helper: attempt k exits with the content of code<k> (else code) and prints out; `inspect` gives OOMKilled;
  // `events` gives the kill events (non-empty: someone sent a signal through the docker API). Every other command is fine.
  const FAKE = `#!/bin/sh
D="$(dirname "$0")"
case "$1" in
  create) echo "id-1"; exit 0 ;;
  start) k=$(( $(cat "$D/n" 2>/dev/null || echo 0) + 1 )); echo $k > "$D/n"; [ -e "$D/hang" ] && exec sleep 30; cat "$D/out" 2>/dev/null; exit "$(cat "$D/code$k" 2>/dev/null || cat "$D/code")" ;;
  inspect) cat "$D/oom"; exit 0 ;;
  events) cat "$D/events" 2>/dev/null; exit 0 ;;
  *) exit 0 ;;
esac
`;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "kiln-fakedocker-"));
    bin = join(dir, "docker");
    writeFileSync(bin, FAKE, { mode: 0o755 });
  });
  const set = (files: Record<string, string>): void => {
    for (const f of ["hang", "out", "code", "code1", "code2", "code3", "oom", "n", "events"]) rmSync(join(dir, f), { force: true });
    for (const [k, v] of Object.entries({ oom: "false", ...files })) writeFileSync(join(dir, k), v);
  };
  const starts = (): number => Number(readFileSync(join(dir, "n"), "utf8"));
  const ctx = (): RunCtx => ({ id: "fake-run-0001", slot: { key: "p-s", labels: {}, runner: { bin } } as unknown as RunCtx["slot"], bin, image: "img", made: { containers: [], volumes: [] } });
  const run = (limits?: IntegrityLimits) => runIntegrity(ctx(), { checkout: "c", grader: "g" }, plan(), "install", limits);
  const small: IntegrityLimits = { ...INTEGRITY_LIMITS, timeoutMs: 300 };
  const CLEAN = "END 0\n";

  test("a timeout is a fail of the head (a problem), not an exception: no free infrastructure retries", async () => {
    set({ hang: "1", code: "0" });
    const r = await run(small);
    assert.equal(r.ok, false);
    assert.match(r.problems[0]!, /could not be listed within 0\.3 s: the tree is too large/);
  });
  test("OOMKilled true (the flag a host gives) is a fail of the head at once, with one try", async () => {
    set({ code: "137", oom: "true" });
    const r = await run();
    assert.equal(r.ok, false);
    assert.match(r.problems[0]!, /memory limit/);
    assert.equal(starts(), 1);
  });
  test("the CI case: exit 137, OOMKilled false, no kill event is a memory kill: three tries, then a fail of the head, never an exception", async () => {
    set({ code: "137" });
    const r = await run();
    assert.equal(r.ok, false);
    assert.match(r.problems[0]!, /killed by the kernel 3 times/);
    assert.equal(starts(), KERNEL_KILL_ATTEMPTS);
  });
  test("one kernel kill that does not come back (a host hiccup) does not condemn the head: the second or third try is used", async () => {
    for (const killed of [1, 2]) {
      const codes = Object.fromEntries(Array.from({ length: killed }, (_, i) => [`code${i + 1}`, "137"]));
      set({ code: "0", out: CLEAN, ...codes });
      assert.equal((await run()).ok, true, `killed ${killed} times`);
      assert.equal(starts(), killed + 1);
    }
  });
  test("exit 137 with a kill event (someone used docker kill or stop) is infrastructure: thrown after one try", async () => {
    set({ code: "137", events: "kill\n" });
    await assert.rejects(run(), /integrity helper failed \(exit 137/);
    assert.equal(starts(), 1);
  });
  test("other deaths (a crash, an unknown output, exit 143) are infrastructure: thrown", async () => {
    set({ code: "1" });
    await assert.rejects(run(), /integrity helper failed \(exit 1/);
    set({ code: "143" });
    await assert.rejects(run(), /integrity helper failed \(exit 143/);
    set({ code: "0", out: "garbage\n" });
    await assert.rejects(run(), /unknown output line/);
  });
  test("exits 20 and 21 are the head's (too many entries, too long a listing); a clean listing passes", async () => {
    for (const [code, re] of [["20", /more than 300000 entries/], ["21", /listing larger than/]] as const) {
      set({ code });
      const r = await run();
      assert.equal(r.ok, false);
      assert.match(r.problems[0]!, re);
    }
    set({ code: "0", out: CLEAN });
    assert.equal((await run()).ok, true);
  });
});

describe("the refusal of a second hard link names its cause (a file: dependency); every other reason is shown as before", () => {
  test("nlink: the code first, then the cause; the file is still a problem (L148: the rule is not loosened)", () => {
    const p = judgeListing(listed([], [{ path: "vendor/alpha/package.json", reason: "nlink" }]), plan());
    assert.equal(p.length, 1);
    assert.match(p[0]!, CAUSE_NLINK);
  });
  test("differential against the message before this change: each other reason is exactly `path: reason`, and nlink starts the same way", () => {
    for (const reason of ["missing", "parent", "notfile", "mode", "size", "content", "unreadable", "depnotdir", "nlink"]) {
      const [line] = judgeListing(listed([], [{ path: "p/q", reason }]), plan());
      assert.ok(line!.startsWith(`"p/q": ${reason}`), reason);
      if (reason !== "nlink") assert.equal(line, `"p/q": ${reason}`);
    }
  });
});
