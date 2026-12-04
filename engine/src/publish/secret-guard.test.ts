import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { cleanup, commitFiles, initBare, tmp } from "../git/test-helpers.ts";
import { parseAddedFiles, unquoteGitPath } from "./diff-parse.ts";
import { PublishError } from "./errors.ts";
import { assertNoSecrets, type ScanFn } from "./secret-guard.ts";

// A made-up marker, not any real token shape.
const MARK = "KILNFAKESECRET_Q7Z1X9";

const dirs: string[] = [];
after(() => cleanup(...dirs));

/** Same shape as the kit scanner: findings never carry the text, but this fake tries to leak it anyway. */
const fakeScan: ScanFn = (text, { path }) =>
  text.split("\n").flatMap((l, i) => (l.includes(MARK) ? [{ rule: "fake-rule", path, line: i + 1, match: l, text }] : []));

const BASE_TREE = { "README.md": "hello\n", "app.env": `# ${MARK} already in base\n`, src: { "a.ts": "one\ntwo\nthree\n" } };

async function repo(): Promise<{ git: string; base: string }> {
  const root = await tmp();
  dirs.push(root);
  const git = await initBare(join(root, "engine.git"));
  const base = await commitFiles(git, BASE_TREE, { branch: "main" });
  return { git, base };
}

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

describe("assertNoSecrets", () => {
  test("clean added lines pass", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "new.txt": "nothing here\n" }, { parent: base });
    await assertNoSecrets({ gitDir: git, base, head, scan: fakeScan });
  });

  test("a secret in a new file is blocked with its real line and no text", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "config.txt": `a\nb\nkey=${MARK}\n` }, { parent: base });
    const e = await blocked(assertNoSecrets({ gitDir: git, base, head, scan: fakeScan }));
    assert.equal(e.code, "SECRET_FOUND");
    assert.deepEqual((e.details["findings"] as unknown[])[0], { commit: head, path: "config.txt", rule: "fake-rule", line: 3 });
    assertNoLeak(e);
  });

  test("a secret in a WIP commit that a later commit removes is still blocked", async () => {
    const { git, base } = await repo();
    const wip = await commitFiles(git, { ...BASE_TREE, "wip.txt": `${MARK}\n` }, { parent: base });
    const head = await commitFiles(git, BASE_TREE, { parent: wip, date: "2026-01-02T00:00:00Z" });
    const e = await blocked(assertNoSecrets({ gitDir: git, base, head, scan: fakeScan }));
    assert.equal(e.code, "SECRET_FOUND");
    assert.equal((e.details["findings"] as { commit: string }[])[0]!.commit, wip);
    assertNoLeak(e);
  });

  test("only added lines count: a secret already in the file is not reported", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "app.env": `# ${MARK} already in base\nPORT=1\n` }, { parent: base });
    await assertNoSecrets({ gitDir: git, base, head, scan: fakeScan });
  });

  test("a secret added to an existing file reports the new-file line", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, src: { "a.ts": `one\ntwo\nthree\nx=${MARK}\n` } }, { parent: base });
    const e = await blocked(assertNoSecrets({ gitDir: git, base, head, scan: fakeScan }));
    assert.equal((e.details["findings"] as { line: number }[])[0]!.line, 4);
  });

  test("a line whose text starts with '++ ' is scanned as added content", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "x.txt": `++ ${MARK}\n` }, { parent: base });
    const e = await blocked(assertNoSecrets({ gitDir: git, base, head, scan: fakeScan }));
    assert.equal(e.code, "SECRET_FOUND");
  });

  test("commits the remote already has are skipped", async () => {
    const { git, base } = await repo();
    const pushed = await commitFiles(git, { ...BASE_TREE, "old.txt": `${MARK}\n` }, { parent: base });
    const head = await commitFiles(git, { ...BASE_TREE, "old.txt": "clean now\n" }, { parent: pushed, date: "2026-01-02T00:00:00Z" });
    await assertNoSecrets({ gitDir: git, base, head, alreadyPushed: [pushed], scan: fakeScan });
    await blocked(assertNoSecrets({ gitDir: git, base, head, scan: fakeScan }));
  });

  test("a .gitattributes that git would read cannot hide text as binary", async () => {
    // A bare repo reads attributes from the tree HEAD points at. Here HEAD (main) carries them.
    const root = await tmp();
    dirs.push(root);
    const git = await initBare(join(root, "engine.git"));
    const tree = { ...BASE_TREE, ".gitattributes": "*.env -diff\n*.cfg binary\n" };
    const base = await commitFiles(git, tree, { branch: "main" });
    const head = await commitFiles(git, { ...tree, "p.env": `${MARK}\n`, "q.cfg": `${MARK}\n` }, { parent: base });
    const e = await blocked(assertNoSecrets({ gitDir: git, base, head, scan: fakeScan }));
    const paths = (e.details["findings"] as { path: string }[]).map((f) => f.path).sort();
    assert.deepEqual(paths, ["p.env", "q.cfg"]);
  });

  test("a binary file is scanned whole, as latin1", async () => {
    const { git, base } = await repo();
    const bin = Buffer.concat([Buffer.from([0, 1, 2, 0xff]), Buffer.from(`${MARK}\n`), Buffer.from([0, 9])]);
    const head = await commitFiles(git, { ...BASE_TREE, "blob.bin": bin }, { parent: base });
    const e = await blocked(assertNoSecrets({ gitDir: git, base, head, scan: fakeScan }));
    assert.equal((e.details["findings"] as { path: string }[])[0]!.path, "blob.bin");
    assertNoLeak(e);
  });

  test("a clean binary file passes", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "img.bin": Buffer.from([0, 1, 2, 3, 0, 255]) }, { parent: base });
    await assertNoSecrets({ gitDir: git, base, head, scan: fakeScan });
  });

  test("a binary file over the limit is blocked as unscannable", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "big.bin": Buffer.alloc(2048, 0) }, { parent: base });
    const e = await blocked(assertNoSecrets({ gitDir: git, base, head, scan: fakeScan, maxFileBytes: 1024 }));
    assert.equal(e.code, "UNSCANNABLE");
    assert.equal(e.details["path"], "big.bin");
  });

  test("a text file adding more than the limit is blocked as unscannable", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "big.txt": "x".repeat(2048) + "\n" }, { parent: base });
    const e = await blocked(assertNoSecrets({ gitDir: git, base, head, scan: fakeScan, maxFileBytes: 1024 }));
    assert.equal(e.code, "UNSCANNABLE");
  });

  test("a scanner that throws blocks the push and its message is dropped", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "c.txt": `${MARK}\n` }, { parent: base });
    const boom: ScanFn = (text) => {
      throw new Error(`failed on ${text}`);
    };
    const e = await blocked(assertNoSecrets({ gitDir: git, base, head, scan: boom }));
    assert.equal(e.code, "SCANNER_FAILED");
    assertNoLeak(e);
  });

  test("a scanner that returns a non-list blocks the push", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "c.txt": "hello\n" }, { parent: base });
    const bad = (() => ({ rule: "x" })) as unknown as ScanFn;
    const e = await blocked(assertNoSecrets({ gitDir: git, base, head, scan: bad }));
    assert.equal(e.code, "SCANNER_FAILED");
  });

  test("a hostile rule name and line are not copied", async () => {
    const { git, base } = await repo();
    const head = await commitFiles(git, { ...BASE_TREE, "c.txt": "hello\n" }, { parent: base });
    const hostile: ScanFn = () => [{ rule: `${MARK} with spaces`, line: "3; rm" }];
    const e = await blocked(assertNoSecrets({ gitDir: git, base, head, scan: hostile }));
    assert.equal((e.details["findings"] as { rule: string; line: unknown }[])[0]!.rule, "unknown");
    assert.equal((e.details["findings"] as { line: unknown }[])[0]!.line, null);
    assertNoLeak(e);
  });

  test("odd file names reach the scanner unchanged", async () => {
    const { git, base } = await repo();
    const names = ['sp ace.txt', 'quo"te.txt', "café.txt", "tab\tname.txt"];
    const files = Object.fromEntries(names.map((n) => [n, `${MARK}\n`]));
    const head = await commitFiles(git, { ...BASE_TREE, ...files }, { parent: base });
    const seen: string[] = [];
    const spy: ScanFn = (text, o) => {
      seen.push(o.path);
      return fakeScan(text, o);
    };
    await blocked(assertNoSecrets({ gitDir: git, base, head, scan: spy }));
    assert.deepEqual(seen.sort(), [...names].sort());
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
