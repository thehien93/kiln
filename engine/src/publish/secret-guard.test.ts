import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, commitFiles, initBare, tmp } from "../git/test-helpers.ts";
import { runGit } from "../git/index.ts";
import { commitTree, setConfig } from "./fixtures/git-fx.ts";
import { MARK, MARKER, scanner } from "./fixtures/refs.ts";
import { parseAddedFiles, unquoteGitPath } from "./diff-parse.ts";
import { PublishError } from "./errors.ts";
import { assertNoSecrets, type SecretScanOptions } from "./secret-guard.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const BASE_TREE = { "README.md": "hello\n", "app.env": `# ${MARK} already in base\n`, src: { "a.ts": "one\ntwo\nthree\n" } };

async function repo(tree: Record<string, unknown> = BASE_TREE): Promise<{ git: string; base: string; root: string }> {
  const root = await tmp();
  dirs.push(root);
  const git = await initBare(join(root, "engine.git"));
  const base = await commitFiles(git, tree as never, { branch: "main" });
  return { git, base, root };
}

type Run = Partial<Omit<SecretScanOptions, "gitDir" | "base" | "head">>;
const scan = (git: string, base: string, head: string, over: Run = {}): Promise<void> =>
  assertNoSecrets({ gitDir: git, base, head, scanner: MARKER, ...over });

async function blocked(p: Promise<void>): Promise<PublishError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof PublishError, String(e));
    return e;
  }
  assert.fail("expected the push to be blocked");
}

function assertNoLeak(e: PublishError): void {
  const everything = [e.message, e.stack ?? "", JSON.stringify(e.details), JSON.stringify(e)].join("\n");
  assert.equal(everything.includes(MARK), false, "matched text must not appear in the error");
  assert.equal(everything.includes("KILNFAKE"), false);
}

const findings = (e: PublishError): { commit: string | null; path: string; rule: string; line: number | null; kind: string }[] =>
  e.details["findings"] as never;

describe("what is scanned", () => {
  test("clean added lines pass", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "new.txt": "nothing here\n" }, { parent: base });
    await scan(git, base, head);
  });

  test("a secret in a new file is blocked with its real line and no text", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "config.txt": `a\nb\nkey=${MARK}\n` }, { parent: base });
    const e = await blocked(scan(git, base, head));
    assert.equal(e.code, "SECRET_FOUND");
    assert.deepEqual(findings(e)[0], { commit: head, path: "config.txt", rule: "fake-rule", line: 3, kind: "added" });
    assertNoLeak(e);
  });

  test("a secret in a WIP commit that a later commit removes is still blocked", async () => {
    const { git, base } = await repo();
    const wip = await commitFiles(git, { ...BASE_TREE, "wip.txt": `${MARK}\n` }, { parent: base });
    const head = await commitFiles(git, BASE_TREE, { parent: wip, date: "2026-01-02T00:00:00Z" });
    const e = await blocked(scan(git, base, head));
    assert.equal(findings(e)[0]!.commit, wip);
    assertNoLeak(e);
  });

  test("a secret added to an existing file reports the new-file line; one already in the file is not reported", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "app.env": `# ${MARK} already in base\nPORT=1\n`, src: { "a.ts": `one\ntwo\nthree\nx=${MARK}\n` } }, { parent: base });
    const e = await blocked(scan(git, base, head));
    assert.deepEqual(findings(e).map((f) => [f.path, f.line, f.kind]), [["src/a.ts", 4, "added"], ["src/a.ts", 4, "final"]]);
  });

  test("a line whose text starts with '++ ' is scanned as added content", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "x.txt": `++ ${MARK}\n` }, { parent: base });
    assert.equal((await blocked(scan(git, base, head))).code, "SECRET_FOUND");
  });

  test("commits the remote already has are skipped", async () => {
    const { git, base } = await repo();
    const pushed = await commitFiles(git, { ...BASE_TREE, "old.txt": `${MARK}\n` }, { parent: base });
    const head = await commitFiles(git, { ...BASE_TREE, "old.txt": "clean now\n" }, { parent: pushed, date: "2026-01-02T00:00:00Z" });
    await scan(git, base, head, { alreadyPushed: [pushed] });
    await blocked(scan(git, base, head));
  });

  test("the final text of a touched file is scanned: a multi-line secret built over several commits", async () => {
    const { git, base } = await repo();
    const pem = (body: string): string => `-----BEGIN FAKE KEY-----\n${body}\n-----END FAKE KEY-----\n`;
    const c1 = await commitFiles(git, { ...BASE_TREE, "k.pem": pem("short") }, { parent: base });
    const head = await commitFiles(git, { ...BASE_TREE, "k.pem": pem("a body that is long enough") }, { parent: c1, date: "2026-01-02T00:00:00Z" });
    // Each commit alone shows the rule nothing: c1 has a short body, c2 adds only the body line.
    await scan(git, base, c1, { scanner: scanner("pemScan") });
    const e = await blocked(scan(git, base, head, { scanner: scanner("pemScan") }));
    assert.deepEqual(findings(e).map((f) => [f.rule, f.kind, f.commit]), [["fake-pem", "final", null]]);
  });

  test("a finding that base already has in the same file does not block", async () => {
    const pem = (body: string): string => `-----BEGIN FAKE KEY-----\n${body}\n-----END FAKE KEY-----\n`;
    const { git, base } = await repo({ ...BASE_TREE, "k.pem": pem("a body that is long enough") });
    const head = await commitFiles(git, { ...BASE_TREE, "k.pem": `${pem("a body that is long enough")}# a clean line\n` }, { parent: base });
    await scan(git, base, head, { scanner: scanner("pemScan") });
  });

  test("a second secret in a file that already had one is a new finding (same rule, one more)", async () => {
    const { git, base } = await repo({ ...BASE_TREE, "f.txt": `${MARK}_ONE\n` });
    const head = await commitFiles(git, { ...BASE_TREE, "f.txt": `${MARK}_ONE\n${MARK}_TWO\n` }, { parent: base });
    const e = await blocked(scan(git, base, head, { scanner: scanner("markerScan") }));
    assert.deepEqual(findings(e).map((f) => [f.kind, f.line]), [["added", 2], ["final", 2]]);
  });

  test("a file name and a commit message are scanned, and so is an author name", async () => {
    const { git, base } = await repo();
    const named = await commitFiles(git, { ...BASE_TREE, [`${MARK}.txt`]: "x\n" }, { parent: base });
    const eName = await blocked(scan(git, base, named));
    assert.ok(findings(eName).some((f) => f.kind === "name"), JSON.stringify(findings(eName)));

    const msg = await commitFiles(git, { ...BASE_TREE, "x.txt": "1\n" }, { parent: base, message: `fix thing ${MARK}` });
    const eMsg = await blocked(scan(git, base, msg));
    assert.deepEqual(findings(eMsg).map((f) => [f.kind, f.commit]), [["message", msg]]);
    assertNoLeak(eMsg);

    const author = (await runGit(
      ["-c", `user.name=${MARK}`, "-c", "user.email=t@example.com", "commit-tree", (await runGit(["rev-parse", `${base}^{tree}`], { gitDir: git })).stdout.toString().trim(), "-p", base, "-m", "m"],
      { gitDir: git },
    )).stdout.toString().trim();
    assert.deepEqual([...new Set(findings(await blocked(scan(git, base, author))).map((f) => f.kind))], ["message"]);
  });

  test("odd file names reach the scanner unchanged", async () => {
    const { git, base, root } = await repo();
    const names = ["sp ace.txt", 'quo"te.txt', "café.txt", "tab\tname.txt"];
    const files = Object.fromEntries(names.map((n) => [n, `${MARK}\n`]));
    const head = await commitFiles(git, { ...BASE_TREE, ...files }, { parent: base });
    const logFile = join(root, "calls.log");
    await blocked(scan(git, base, head, { scanner: scanner("markerScan", { logFile }) }));
    const seen = readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => l.split("\t").slice(0, -1).join("\t"));
    for (const n of names) assert.ok(seen.includes(n), `scanner never saw ${JSON.stringify(n)}`);
  });
});

describe("the real kit scanner in the worker", () => {
  const real = { modulePath: fileURLToPath(new URL("../../../kit/templates/.kiln/lib/secret-scan.mjs", import.meta.url)), exportName: "scanText" };
  // Built at run time: a literal here would be a finding for the repo's own scan of tracked files.
  const aws = ["AKIA", "ABCDEFGH", "12345678"].join("");

  test("finds a secret in added lines, reports rule and line, never the text", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "cfg.txt": `a=1\nkey=${aws}\n` }, { parent: base });
    const e = await blocked(scan(git, base, head, { scanner: real }));
    assert.equal(e.code, "SECRET_FOUND");
    assert.deepEqual(findings(e)[0], { commit: head, path: "cfg.txt", rule: "aws-access-key-id", line: 2, kind: "added" });
    assert.equal([e.message, e.stack ?? "", JSON.stringify(e.details)].join("\n").includes(aws), false);
  });

  test("a clean push passes, and a secret already in the same file in base does not block (same fingerprint)", async () => {
    const { git, base } = await repo({ ...BASE_TREE, "old.txt": `key=${aws}\n` });
    const head = await commitFiles(git, { ...BASE_TREE, "old.txt": `key=${aws}\nplain line\n`, "new.txt": "ok\n" }, { parent: base });
    await scan(git, base, head, { scanner: real });
  });
});

describe("text in other encodings", () => {
  const text = `key=${MARK}\n`;
  const u32 = (s: string, be: boolean): Buffer => {
    const out = Buffer.alloc(s.length * 4);
    [...s].forEach((ch, i) => (be ? out.writeUInt32BE(ch.codePointAt(0)!, i * 4) : out.writeUInt32LE(ch.codePointAt(0)!, i * 4)));
    return out;
  };
  const cases: [string, Buffer][] = [
    ["UTF-16LE with BOM", Buffer.from(`﻿${text}`, "utf16le")],
    ["UTF-16BE with BOM", Buffer.from(`﻿${text}`, "utf16le").swap16()],
    ["UTF-16LE without BOM", Buffer.from(text, "utf16le")],
    ["UTF-16BE without BOM", Buffer.from(text, "utf16le").swap16()],
    ["UTF-32LE", u32(text, false)],
    ["UTF-32BE", u32(text, true)],
  ];
  for (const [name, bytes] of cases) {
    test(`${name}: found in the added file and in its final text`, async () => {
      const { git, base } = await repo();
      const head = await commitFiles(git, { ...BASE_TREE, "enc.txt": bytes }, { parent: base });
      const e = await blocked(scan(git, base, head));
      assert.equal(e.code, "SECRET_FOUND");
      assert.deepEqual([...new Set(findings(e).map((f) => f.kind))].sort(), ["added", "final"]);
      assertNoLeak(e);
    });
  }

  test("a multi-line secret built over commits in a UTF-16 file is found", async () => {
    const pem = (body: string): Buffer => Buffer.from(`﻿-----BEGIN FAKE KEY-----\n${body}\n-----END FAKE KEY-----\n`, "utf16le");
    const { git, base } = await repo();
    const c1 = await commitFiles(git, { ...BASE_TREE, "k.pem": pem("short") }, { parent: base });
    await scan(git, base, c1, { scanner: scanner("pemScan") });
    const head = await commitFiles(git, { ...BASE_TREE, "k.pem": pem("a body that is long enough") }, { parent: c1, date: "2026-01-02T00:00:00Z" });
    const e = await blocked(scan(git, base, head, { scanner: scanner("pemScan") }));
    assert.ok(findings(e).some((f) => f.kind === "final"));
  });

  test("UTF-16 text that is clean passes, and one the base already had does not block the final scan", async () => {
    const { git, base } = await repo({ ...BASE_TREE, "old.txt": Buffer.from(text, "utf16le") });
    const head = await commitFiles(git, { ...BASE_TREE, "old.txt": Buffer.from(text, "utf16le"), "new.txt": "ok\n" }, { parent: base });
    await scan(git, base, head); // untouched binary file: not in the diff at all
  });
});

describe("scanner output and location", () => {
  test("a scanner that returns a huge list neither overflows the stack nor lets the push through", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "c.txt": "hello\n" }, { parent: base });
    const e = await blocked(scan(git, base, head, { scanner: scanner("manyScan") }));
    assert.equal(e.code, "SECRET_FOUND");
    assert.ok((e.details["total"] as number) > 1000);
    assert.deepEqual(e.details["findings"], []);
  });

  test("a reply forged by the scanner itself fails the push", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "c.txt": "hello\n" }, { parent: base });
    assert.equal((await blocked(scan(git, base, head, { scanner: scanner("forgeScan") }))).code, "SCANNER_FAILED");
  });

  test("a scanner module inside the project directory is refused", async () => {
    const { git, base, root } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "c.txt": "hello\n" }, { parent: base });
    const inside = { ...scanner("cleanScan"), modulePath: join(root, "scan.ts") };
    const e = await blocked(scan(git, base, head, { scanner: inside }));
    assert.equal(e.code, "INVALID_ARGUMENT");
    assert.match(e.message, /engine's own copy/);
  });
});

describe("binary and oversized content", () => {
  test("a binary file is scanned whole, as latin1", async () => {
    const { git, base } = await repo();
    const bin = Buffer.concat([Buffer.from([0, 1, 2, 0xff]), Buffer.from(`${MARK}\n`), Buffer.from([0, 9])]);
    const head = await commitFiles(git, { ...BASE_TREE, "blob.bin": bin }, { parent: base });
    const e = await blocked(scan(git, base, head));
    assert.equal(findings(e)[0]!.path, "blob.bin");
    assertNoLeak(e);
  });

  test("a clean binary file passes", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "img.bin": Buffer.from([0, 1, 2, 3, 0, 255]) }, { parent: base });
    await scan(git, base, head);
  });

  test("a binary file over the limit is blocked as unscannable", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "big.bin": Buffer.alloc(2048, 0) }, { parent: base });
    const e = await blocked(scan(git, base, head, { maxFileBytes: 1024 }));
    assert.equal(e.code, "UNSCANNABLE");
  });

  test("a text file adding more than the limit is blocked as unscannable", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "big.txt": `${"x".repeat(2048)}\n` }, { parent: base });
    assert.equal((await blocked(scan(git, base, head, { maxFileBytes: 1024 }))).code, "UNSCANNABLE");
  });
});

describe("the scanner runs in a worker with hard limits", () => {
  async function pushable(): Promise<{ git: string; base: string; head: string }> {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "c.txt": "hello\n" }, { parent: base });
    return { git, base, head };
  }

  test("a catastrophic regex is cut off at the per-file timeout", async () => {
    const { git, base, head } = await pushable();
    const t0 = Date.now();
    const e = await blocked(scan(git, base, head, { scanner: scanner("catastrophicScan"), limits: { fileTimeoutMs: 400 } }));
    assert.equal(e.code, "UNSCANNABLE");
    assert.match(e.message, /did not answer within 400 ms/);
    assert.ok(Date.now() - t0 < 8000, "returned promptly");
  });

  test("a scanner that never returns is cut off at the per-file timeout", async () => {
    const { git, base, head } = await pushable();
    const e = await blocked(scan(git, base, head, { scanner: scanner("hangScan"), limits: { fileTimeoutMs: 300 } }));
    assert.equal(e.code, "UNSCANNABLE");
  });

  test("the per-push timeout stops a scanner that is slow on every file", async () => {
    const { git, base, head } = await pushable();
    const e = await blocked(scan(git, base, head, { scanner: scanner("hangScan"), limits: { fileTimeoutMs: 60_000, totalTimeoutMs: 300 } }));
    assert.equal(e.code, "UNSCANNABLE");
    assert.match(e.message, /for this push/);
  });

  test("the engine thread keeps running while the scanner is stuck", async () => {
    const { git, base, head } = await pushable();
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    await blocked(scan(git, base, head, { scanner: scanner("catastrophicScan"), limits: { fileTimeoutMs: 600 } }));
    clearInterval(timer);
    assert.ok(ticks >= 10, `the event loop was blocked (${ticks} ticks)`);
  });

  test("a scanner that throws blocks the push and its message is dropped", async () => {
    const { git, base, head } = await pushable();
    const e = await blocked(scan(git, base, head, { scanner: scanner("throwsScan") }));
    assert.equal(e.code, "SCANNER_FAILED");
    assert.equal(e.message.includes("failed on"), false);
    assertNoLeak(e);
  });

  test("a scanner that exits the worker blocks the push", async () => {
    const { git, base, head } = await pushable();
    assert.equal((await blocked(scan(git, base, head, { scanner: scanner("exitsScan") }))).code, "SCANNER_FAILED");
  });

  test("a scanner that returns garbage blocks the push", async () => {
    const { git, base, head } = await pushable();
    for (const name of ["garbageScan", "garbageFnScan"]) {
      assert.equal((await blocked(scan(git, base, head, { scanner: scanner(name) }))).code, "SCANNER_FAILED", name);
    }
  });

  test("a scanner that runs out of memory is stopped at the memory limit", async () => {
    const { git, base, head } = await pushable();
    const e = await blocked(scan(git, base, head, { scanner: scanner("memoryScan"), limits: { memoryMb: 64, fileTimeoutMs: 30_000 } }));
    assert.equal(e.code, "UNSCANNABLE");
    assert.match(e.message, /memory/);
  });

  test("a hostile finding (odd rule, string line, text in the fingerprint) is not copied", async () => {
    const { git, base, head } = await pushable();
    const e = await blocked(scan(git, base, head, { scanner: scanner("hostileScan") }));
    assert.equal(findings(e)[0]!.rule, "unknown");
    assert.equal(findings(e)[0]!.line, null);
    assertNoLeak(e);
  });

  test("a module or export that cannot be loaded blocks the push", async () => {
    const { git, base, head } = await pushable();
    const ok = scanner("cleanScan");
    for (const s of [scanner("noSuchExport"), scanner("notAFunctionValue"), { ...ok, modulePath: join(await tmp(), "gone.ts") }]) {
      assert.equal((await blocked(scan(git, base, head, { scanner: s }))).code, "SCANNER_FAILED");
    }
    for (const s of [{ ...ok, modulePath: "relative/scan.ts" }, { ...ok, exportName: "a b" }]) {
      assert.equal((await blocked(scan(git, base, head, { scanner: s }))).code, "INVALID_ARGUMENT");
    }
  });

  test("more items than the cap blocks the push", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "1.txt": "1\n", "2.txt": "2\n", "3.txt": "3\n" }, { parent: base });
    const e = await blocked(scan(git, base, head, { limits: { maxItems: 2 } }));
    assert.equal(e.code, "UNSCANNABLE");
    assert.match(e.message, /more than 2 items/);
  });

  test("more bytes than the cap blocks the push", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "1.txt": `${"x".repeat(300)}\n` }, { parent: base });
    assert.equal((await blocked(scan(git, base, head, { limits: { maxTotalBytes: 200 } }))).code, "UNSCANNABLE");
  });

  test("the lock's abort signal terminates the worker", async () => {
    const { git, base, head } = await pushable();
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 300);
    const t0 = Date.now();
    const e = await blocked(scan(git, base, head, { scanner: scanner("hangScan"), limits: { fileTimeoutMs: 30_000 }, signal: ctl.signal }));
    assert.equal(e.code, "ABORTED");
    assert.ok(Date.now() - t0 < 10_000);
  });

  test("an already aborted signal never starts a scan", async () => {
    const { git, base, head } = await pushable();
    const ctl = new AbortController();
    ctl.abort();
    assert.equal((await blocked(scan(git, base, head, { signal: ctl.signal }))).code, "ABORTED");
  });
});

describe("each git flag has a test that goes red without it", () => {
  test("-m: a secret that exists only in a merge commit (and a later merge removes) is found", async () => {
    const { git, base } = await repo();
    const side = await commitFiles(git, { ...BASE_TREE, side: "1\n" }, { parent: base });
    const main2 = await commitFiles(git, { ...BASE_TREE, extra: "1\n" }, { parent: base, date: "2026-01-02T00:00:00Z" });
    const evil = await commitTree(git, { ...BASE_TREE, extra: "1\n", "evil.txt": `${MARK}\n` }, [main2, side]);
    const cleanup2 = await commitFiles(git, { ...BASE_TREE, extra: "1\n" }, { parent: main2, date: "2026-01-05T00:00:00Z" });
    const head = await commitTree(git, { ...BASE_TREE, extra: "1\n" }, [evil, cleanup2], { date: "2026-01-06T00:00:00Z" });
    const e = await blocked(scan(git, base, head));
    assert.deepEqual(findings(e).map((f) => [f.path, f.commit, f.kind]), [["evil.txt", evil, "added"]]);
  });

  test("--root: a secret in a root commit of an unrelated history (later removed) is found", async () => {
    const { git, base } = await repo();
    const root = await commitTree(git, { "w.txt": `${MARK}\n` }, [], { message: "orphan" });
    const head = await commitTree(git, { "w2.txt": "clean\n" }, [root], { date: "2026-01-04T00:00:00Z" });
    const e = await blocked(scan(git, base, head));
    assert.deepEqual(findings(e).map((f) => [f.path, f.commit]), [["w.txt", root]]);
  });

  test("--attr-source: a -diff file in HEAD that held an old secret in base, with a clean added line, is not blocked", async () => {
    // Bare repos read attributes from the tree HEAD points at; here that is main, with `*.cfg -diff`.
    const tree = { ...BASE_TREE, ".gitattributes": "*.cfg -diff\n", "q.cfg": `old ${MARK}\n` };
    const { git, base } = await repo(tree);
    const head = await commitFiles(git, { ...tree, "q.cfg": `old ${MARK}\nnew clean line\n` }, { parent: base });
    await scan(git, base, head);
  });

  test("--attr-source: added lines of a -diff file still get their real line numbers", async () => {
    const tree = { ...BASE_TREE, ".gitattributes": "*.cfg -diff\n", "q.cfg": "a\nb\n" };
    const { git, base } = await repo(tree);
    const head = await commitFiles(git, { ...tree, "q.cfg": `a\nb\nk=${MARK}\n` }, { parent: base });
    const e = await blocked(scan(git, base, head));
    assert.deepEqual(findings(e)[0], { commit: head, path: "q.cfg", rule: "fake-rule", line: 3, kind: "added" });
  });

  test("repo diff config (diff.noprefix) does not hide the added lines (regression: plumbing ignores it)", async () => {
    const { git, base } = await repo();
    await setConfig(git, "diff.noprefix", "true");
    const head = await commitFiles(git, { ...BASE_TREE, "k.txt": `${MARK}\n` }, { parent: base });
    const e = await blocked(scan(git, base, head));
    assert.equal(findings(e)[0]!.kind, "added");
  });

  test("repo diff config (mnemonicPrefix, srcPrefix, quotePath=false) does not hide them either", async () => {
    const { git, base } = await repo();
    await setConfig(git, "diff.mnemonicPrefix", "true");
    await setConfig(git, "diff.srcPrefix", "SRC/");
    await setConfig(git, "core.quotePath", "false");
    const head = await commitFiles(git, { ...BASE_TREE, "k.txt": `${MARK}\n` }, { parent: base });
    assert.equal(findings(await blocked(scan(git, base, head)))[0]!.kind, "added");
  });
});

describe("base moved on since the branch forked", () => {
  test("a change base made after the fork is not counted against the branch", async () => {
    // At the fork f.txt held a marker; base then removed it. The branch never touched f.txt.
    const forkTree = { ...BASE_TREE, "f.txt": `${MARK}\n` };
    const { git, base: fork } = await repo(forkTree);
    const baseTip = await commitFiles(git, { ...BASE_TREE, "f.txt": "clean\n" }, { parent: fork, branch: "main", date: "2026-01-02T00:00:00Z" });
    const head = await commitFiles(git, { ...forkTree, "mine.txt": "ok\n" }, { parent: fork, date: "2026-01-03T00:00:00Z" });
    await scan(git, baseTip, head);
  });
});

describe("diff parsing", () => {
  test("unquoteGitPath", () => {
    assert.equal(unquoteGitPath('"a\\tb"'), "a\tb");
    assert.equal(unquoteGitPath('"caf\\303\\251"'), "café");
    assert.equal(unquoteGitPath('"q\\"x"'), 'q"x');
  });

  test("a deletion adds nothing", () => {
    const out = `${"a".repeat(40)}\ndiff --git a/x b/x\ndeleted file mode 100644\nindex ${"b".repeat(40)}..${"0".repeat(40)}\n--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n`;
    const files = parseAddedFiles(out);
    assert.equal(files.length, 1);
    assert.equal(files[0]!.added.size, 0);
    assert.equal(files[0]!.newBlob, null);
  });
});
