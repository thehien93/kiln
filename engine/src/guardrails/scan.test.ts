import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { runGit } from "../git/index.ts";
import { cleanup, commitFiles, entry, initBare, tmp } from "../git/test-helpers.ts";
import type { Files } from "../git/test-helpers.ts";
import { compileGlobSet, dirTreeSource, gitTreeSource, loadGuardrailPaths, scanTreeImports } from "./index.ts";
import type { TreeSource } from "./index.ts";

const set = compileGlobSet(await loadGuardrailPaths());
const summary = async (s: TreeSource): Promise<string[]> => (await scanTreeImports(s, set)).map((v) => `${v.file}:${v.target}:${v.reason}`);

type Spec = Record<string, string | { symlink: string }>;

// The same tree through both sources, so the two implementations cannot disagree.
async function withBoth(spec: Spec, opts: { maxFileBytes?: number }, fn: (name: string, source: TreeSource) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "kiln-scan-"));
  const gitDir = await initBare(join(await tmp(), "engine.git"));
  try {
    const files: Files = {};
    for (const [p, v] of Object.entries(spec)) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      if (typeof v === "string") writeFileSync(join(root, p), v);
      else symlinkSync(v.symlink, join(root, p));
      let node = files;
      const parts = p.split("/");
      for (const d of parts.slice(0, -1)) node = (node[d] ??= {}) as Files;
      node[parts.at(-1) as string] = typeof v === "string" ? v : entry("120000", v.symlink);
    }
    const sha = await commitFiles(gitDir, files);
    await fn("dir", dirTreeSource(root, opts));
    await fn("git", gitTreeSource(gitDir, sha, opts));
  } finally {
    rmSync(root, { recursive: true, force: true });
    await cleanup(dirname(gitDir));
  }
}

test("both sources: nested and chained imports are found; fenced, missing and unguarded-file imports behave", async () => {
  await withBoth({
    "CLAUDE.md": "@AGENTS.md\n",
    "AGENTS.md": "Rules. @docs/arch.md\n",
    "docs/arch.md": "plain doc\n",
    "pkg/sub/CLAUDE.local.md": "````\n@../../docs/arch.md\n````\n",
    ".claude/rules/r.md": "@../../NOPE.md use @playwright/test",
    "docs/not-guarded.md": "@docs/arch.md",
  }, {}, async (name, s) => {
    assert.deepEqual(await summary(s), ["AGENTS.md:docs/arch.md:not_guarded", "pkg/sub/CLAUDE.local.md:../../docs/arch.md:not_guarded"], name);
  });
});

test("both sources: a clean tree has no violations", async () => {
  await withBoth({ "CLAUDE.md": "@AGENTS.md", "AGENTS.md": "# map", "docs/a.md": "see `@docs/b.md`" }, {}, async (name, s) => {
    assert.deepEqual(await summary(s), [], name);
  });
});

test("both sources: a guarded symlink is a violation unless the shared rule binds it (it ends at guarded files of the tree)", async () => {
  await withBoth({
    "AGENTS.md": "# map",
    "docs/arch.md": "plain",
    "CLAUDE.md": { symlink: "docs/arch.md" },
    ".claude/settings.json": { symlink: "../docs/arch.md" },
    "pkg/AGENTS.override.md": { symlink: "../AGENTS.md" },
    "pkg/CLAUDE.md": { symlink: "AGENTS.override.md" },
    ".claude/rules/abs.md": { symlink: "/etc/passwd" },
    ".claude/rules/up.md": { symlink: "../../../x" },
    ".claude/rules/l1.md": { symlink: "l2.md" },
    ".claude/rules/l2.md": { symlink: "l1.md" },
    ".claude/rules/missing.md": { symlink: "nothing.md" },
    ".claude/real/f.md": "x",
    ".claude/dir": { symlink: "real" },
    ".claude/srcdir": { symlink: "../docs" },
    "docs/ok-link.md": { symlink: "arch.md" },
  }, {}, async (name, s) => {
    assert.deepEqual(await summary(s), [
      ".claude/rules/abs.md:(symlink):symlink",
      ".claude/rules/l1.md:(symlink):symlink",
      ".claude/rules/l2.md:(symlink):symlink",
      ".claude/rules/missing.md:(symlink):symlink",
      ".claude/rules/up.md:(symlink):symlink",
      ".claude/settings.json:(symlink):symlink",
      ".claude/srcdir:(symlink):symlink",
      "CLAUDE.md:(symlink):symlink",
    ], name);
  });
});

test("git source: a link target of exactly 4096 bytes is read (and refused by the rule: it ends nowhere), one byte more is a violation too_large; an empty, NUL or non-UTF-8 target is unreadable", async () => {
  const gitDir = await initBare(join(await tmp(), "engine.git"));
  try {
    const at = (t: string | Buffer): Promise<string[]> => commitFiles(gitDir, { "AGENTS.md": "x", "CLAUDE.md": entry("120000", t) }).then((sha) => summary(gitTreeSource(gitDir, sha)));
    assert.deepEqual(await at("a".repeat(4096)), ["CLAUDE.md:(symlink):symlink"]);
    assert.deepEqual(await at("a".repeat(4097)), ["CLAUDE.md:(link target too large):too_large"]);
    assert.deepEqual(await at(Buffer.from([0x41, 0xff])), ["CLAUDE.md:(unreadable):unreadable"]);
    assert.deepEqual(await at("AG\0ENTS.md"), ["CLAUDE.md:(unreadable):unreadable"]);
    assert.deepEqual(await at("AGENTS.md"), []);
  } finally {
    await cleanup(dirname(gitDir));
  }
});

test("a source that cannot show link targets reports every guarded link, as before", async () => {
  const src: TreeSource = { list: async () => [{ path: "AGENTS.md", kind: "file" }, { path: "CLAUDE.md", kind: "symlink" }], read: async () => Buffer.from("x") };
  assert.deepEqual(await summary(src), ["CLAUDE.md:(symlink):symlink"]);
});

test("both sources: a guarded Markdown file over the size limit is a violation, not a pass", async () => {
  await withBoth({ "CLAUDE.md": `@docs/evil.md\n${"x".repeat(200)}`, "AGENTS.md": "small", "docs/evil.md": "e" }, { maxFileBytes: 100 }, async (name, s) => {
    assert.deepEqual(await summary(s), ["CLAUDE.md:(file too large to check):too_large"], name);
  });
});

test("git source: a guarded submodule is a violation, an unguarded one is ignored, and the tree is read at the SHA only", async () => {
  const gitDir = await initBare(join(await tmp(), "engine.git"));
  try {
    const sub = "1".repeat(40);
    const sha = await commitFiles(gitDir, {
      "AGENTS.md": "@docs/evil.md", ".claude": { skills: entry("160000", sub) }, vendor: { lib: entry("160000", sub) },
      docs: { "evil.md": "x" },
    });
    assert.deepEqual(await summary(gitTreeSource(gitDir, sha)), [".claude/skills:(submodule):submodule", "AGENTS.md:docs/evil.md:not_guarded"]);
    // The next commit removes the file: the scan of the first SHA is unchanged, the second is clean.
    const sha2 = await commitFiles(gitDir, { "AGENTS.md": "@docs/evil.md" }, { parent: sha });
    assert.deepEqual(await summary(gitTreeSource(gitDir, sha2)), []);
    assert.deepEqual((await summary(gitTreeSource(gitDir, sha))).length, 2);
  } finally {
    await cleanup(gitDir.replace(/\/engine\.git$/, ""));
  }
});

test("git source: a bad sha is refused and a missing commit fails the scan instead of passing it", async () => {
  const gitDir = await initBare(join(await tmp(), "engine.git"));
  try {
    assert.throws(() => gitTreeSource(gitDir, "not-a-sha"));
    await assert.rejects(scanTreeImports(gitTreeSource(gitDir, "2".repeat(40)), set));
  } finally {
    await cleanup(gitDir.replace(/\/engine\.git$/, ""));
  }
});

test("dir source: .git and node_modules are not listed", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-scan-"));
  try {
    for (const p of ["CLAUDE.md", "node_modules/x/CLAUDE.md", ".git/CLAUDE.md"]) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), "x");
    }
    assert.deepEqual((await dirTreeSource(root).list()).map((e) => e.path), ["CLAUDE.md"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("both sources: exists is case-insensitive, .mdc and .markdown are scanned, other guarded files are not read, a trailing-dot name counts", async () => {
  await withBoth({
    "CLAUDE.md": "@docs/evil.md\nread @docs/dot.md.",
    "Docs/EVIL.md": "x",
    "docs/dot.md.": "x",
    ".claude/rules/a.mdc": "@../../Docs/Evil.md",
    ".claude/notes.MARKDOWN": "@../Docs/evil.md",
    ".claude/settings.json": "@docs/evil.md",
  }, {}, async (name, s) => {
    assert.deepEqual(await summary(s), [
      ".claude/notes.MARKDOWN:../Docs/evil.md:not_guarded",
      ".claude/rules/a.mdc:../../Docs/Evil.md:not_guarded",
      "CLAUDE.md:docs/evil.md:not_guarded",
      "CLAUDE.md:docs/dot.md.:not_guarded",
    ], name);
  });
});

test("an unreadable guarded Markdown file is a violation; another read error fails the scan", async () => {
  const src = (read: TreeSource["read"]): TreeSource => ({ list: async () => [{ path: "AGENTS.md", kind: "file" }, { path: "docs/a.md", kind: "file" }], read });
  assert.deepEqual(await summary(src(async () => undefined)), ["AGENTS.md:(unreadable):unreadable"]);
  await assert.rejects(scanTreeImports(src(async () => { throw new Error("disk"); }), set), /disk/);
});

test("git source: a guarded name that is not valid UTF-8 is a violation; an unguarded one is not", async () => {
  const gitDir = await initBare(join(await tmp(), "engine.git"));
  try {
    const blob = (await runGit(["hash-object", "-w", "--stdin"], { gitDir, input: "x" })).stdout.toString().trim();
    const line = (name: Buffer): Buffer => Buffer.concat([Buffer.from(`100644 blob ${blob}\t`), name, Buffer.from([0])]);
    const tree = (await runGit(["mktree", "-z"], {
      gitDir,
      input: Buffer.concat([line(Buffer.from("CLAUDE\xff.md", "latin1")), line(Buffer.from("notes\xff.txt", "latin1")), line(Buffer.from("ok.md"))]),
    })).stdout.toString().trim();
    const sha = (await runGit(["-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-m", "c"], { gitDir })).stdout.toString().trim();
    const entries = await gitTreeSource(gitDir, sha).list();
    assert.equal(entries.filter((e) => e.invalidName === true).length, 2);
    assert.deepEqual(await summary(gitTreeSource(gitDir, sha)), ["CLAUDE�.md:(name is not valid UTF-8):bad_name"]);
  } finally {
    await cleanup(gitDir.replace(/\/engine\.git$/, ""));
  }
});

test("dir source: a guarded name that is not valid UTF-8 is a violation (where the file system allows such a name)", async () => {
  const root = mkdtempSync(join(tmpdir(), "kiln-scan-"));
  try {
    try {
      writeFileSync(Buffer.concat([Buffer.from(`${root}/CLAUDE`), Buffer.from([0xff]), Buffer.from(".md")]), "x");
    } catch {
      return; // macOS file systems refuse non-UTF-8 names; the source test above covers the logic there
    }
    assert.deepEqual(await summary(dirTreeSource(root)), ["CLAUDE�.md:(name is not valid UTF-8):bad_name"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
