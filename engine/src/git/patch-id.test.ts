import assert from "node:assert/strict";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { GitError } from "./errors.ts";
import { patchId } from "./read.ts";
import { runGit } from "./run.ts";
import { cleanup, commitFiles, initBare, tmp } from "./test-helpers.ts";

const PY = "def f():\n    if x:\n        return 1\n    return 2\n";
const PY_REINDENTED = "def f():\n    if x:\n            return 1\n    return 2\n";
const PNG_A = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 4, 5]);
const PNG_B = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 9, 8, 7, 6, 5]);
const PNG_C = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 4, 6]);

async function repo(): Promise<{ dir: string; git: string }> {
  const dir = await tmp();
  return { dir, git: await initBare(join(dir, "e.git")) };
}

async function legacyPatchId(git: string, a: string, b: string): Promise<string> {
  // Control: git's default (whitespace-insensitive, no --verbatim) mode on the same diff.
  const d = await runGit(["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", a, b], { gitDir: git });
  const r = await runGit(["patch-id"], { gitDir: git, input: d.stdout });
  return r.stdout.toString().split(" ")[0]!;
}

test("whitespace-only change gets a different id (control: default patch-id would not)", async () => {
  const { dir, git } = await repo();
  try {
    const base = await commitFiles(git, { "a.py": PY });
    const reindented = await commitFiles(git, { "a.py": PY_REINDENTED }, { parent: base });
    const other = await commitFiles(git, { "a.py": PY.replace("return 1", "return 3") }, { parent: base });
    const sameShapeOther = await commitFiles(git, { "a.py": PY_REINDENTED.replace("return 1", "return 3") }, { parent: base });
    const ws = await patchId(git, base, reindented);
    assert.ok(ws);
    assert.notEqual(ws, await patchId(git, base, other));
    assert.notEqual(await patchId(git, base, other), await patchId(git, base, sameShapeOther), "indent difference must matter");
    // Control: whitespace-insensitive mode sees the reindent as the id of an empty-ish change; it differs from verbatim.
    const plainOther = await legacyPatchId(git, base, other);
    const plainShapeOther = await legacyPatchId(git, base, sameShapeOther);
    assert.equal(plainOther, plainShapeOther, "control: default patch-id ignores the extra indent");
  } finally {
    await cleanup(dir);
  }
});

test("binary-only changes carry content: different bytes differ, same edit on two bases matches", async () => {
  const { dir, git } = await repo();
  try {
    const base1 = await commitFiles(git, { "i.png": PNG_A, x: "1" });
    const toB = await commitFiles(git, { "i.png": PNG_B, x: "1" }, { parent: base1 });
    const toC = await commitFiles(git, { "i.png": PNG_C, x: "1" }, { parent: base1 });
    assert.notEqual(await patchId(git, base1, toB), await patchId(git, base1, toC));
    // Same edit A->B on an unrelated base that also has file y.
    const base2 = await commitFiles(git, { "i.png": PNG_A, x: "1", y: "2" });
    const toB2 = await commitFiles(git, { "i.png": PNG_B, x: "1", y: "2" }, { parent: base2 });
    assert.equal(await patchId(git, base1, toB), await patchId(git, base2, toB2));
  } finally {
    await cleanup(dir);
  }
});

const BODY = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n") + "\n";

test("a clean rebase gives a new SHA and the same id; a base edit inside the 3 context lines changes it", async () => {
  const { dir, git } = await repo();
  try {
    const base = await commitFiles(git, { "f.txt": BODY, "g.txt": "g\n" }, { date: "2026-01-01T00:00:00Z" });
    const edited = BODY.replace("line 20", "line 20 EDITED");
    const head = await commitFiles(git, { "f.txt": edited, "g.txt": "g\n" }, { parent: base, date: "2026-01-02T00:00:00Z" });

    // New base touches only a far-away file.
    const newBase = await commitFiles(git, { "f.txt": BODY, "g.txt": "g changed\n" }, { parent: base, date: "2026-01-03T00:00:00Z" });
    const rebased = await commitFiles(git, { "f.txt": edited, "g.txt": "g changed\n" }, { parent: newBase, date: "2026-01-04T00:00:00Z" });
    assert.notEqual(rebased, head);
    assert.equal(await patchId(git, newBase, rebased), await patchId(git, base, head));

    // New base edits line 21, inside the 3 context lines of the head's hunk: accepted behaviour, the id changes.
    const nearBody = BODY.replace("line 21", "line 21 NEAR");
    const nearBase = await commitFiles(git, { "f.txt": nearBody, "g.txt": "g\n" }, { parent: base, date: "2026-01-05T00:00:00Z" });
    const nearRebased = await commitFiles(git, { "f.txt": nearBody.replace("line 20", "line 20 EDITED"), "g.txt": "g\n" }, { parent: nearBase, date: "2026-01-06T00:00:00Z" });
    assert.notEqual(await patchId(git, nearBase, nearRebased), await patchId(git, base, head));
  } finally {
    await cleanup(dir);
  }
});

test("an empty diff returns null, and bad input is rejected before git runs", async () => {
  const { dir, git } = await repo();
  try {
    const a = await commitFiles(git, { f: "1" });
    const b = await commitFiles(git, { f: "1" }, { parent: a, date: "2026-02-02T00:00:00Z" });
    assert.notEqual(a, b);
    assert.equal(await patchId(git, a, b), null);
    await assert.rejects(patchId(git, "HEAD", b), (e: unknown) => e instanceof GitError && e.code === "INVALID_ARGUMENT");
  } finally {
    await cleanup(dir);
  }
});

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

async function rawId(git: string, a: string, b: string): Promise<string> {
  // The same command as patchId, but attributes come from the HEAD tree. Some git versions
  // (2.45) do that by default in a bare repo and others (2.56) do not, so ask for it explicitly.
  const d = await runGit(["--attr-source=HEAD", "diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", a, b], { gitDir: git });
  return (await runGit(["patch-id", "--verbatim"], { gitDir: git, input: d.stdout })).stdout.toString().split(" ")[0]!;
}

test("the empty tree object is usable in a fresh bare repo", async () => {
  const { dir, git } = await repo();
  try {
    const t = await runGit(["cat-file", "-t", EMPTY_TREE], { gitDir: git });
    assert.equal(t.stdout.toString().trim(), "tree");
  } finally {
    await cleanup(dir);
  }
});

const HOSTILE: Array<{ name: string; attrs: string; config?: string }> = [
  { name: "* -diff", attrs: "* -diff\n" },
  { name: "* binary", attrs: "* binary\n" },
  { name: "custom driver", attrs: "*.txt diff=evil\n", config: '[diff "evil"]\n\tbinary = true\n' },
];

for (const h of HOSTILE) {
  test(`.gitattributes in the HEAD tree (${h.name}) does not change the id (control: attributes read from HEAD do change it)`, async () => {
    const body = (n: string) => Array.from({ length: 12 }, (_, i) => `row ${i} ${i === 6 ? n : ""}`).join("\n") + "\n";
    const plain = await repo();
    const hostile = await repo();
    try {
      const pb = await commitFiles(plain.git, { "f.txt": body("one") });
      const ph = await commitFiles(plain.git, { "f.txt": body("two") }, { parent: pb });
      const files = (v: string) => ({ ".gitattributes": h.attrs, "f.txt": v });
      const hb = await commitFiles(hostile.git, files(body("one")));
      const hh = await commitFiles(hostile.git, files(body("two")), { parent: hb, branch: "main" });
      if (h.config) await appendFile(join(hostile.git, "config"), h.config);
      const expected = await patchId(plain.git, pb, ph);
      assert.ok(expected);
      assert.notEqual(await rawId(hostile.git, hb, hh), expected, "control: attributes read from HEAD must change the id");
      assert.equal(await patchId(hostile.git, hb, hh), expected);
    } finally {
      await cleanup(plain.dir, hostile.dir);
    }
  });
}
