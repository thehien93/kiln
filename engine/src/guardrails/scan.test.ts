import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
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

test("both sources: a guarded path that is a symlink is a violation, whatever it points at", async () => {
  await withBoth({
    "AGENTS.md": "# map",
    "docs/arch.md": "plain",
    "CLAUDE.md": { symlink: "docs/arch.md" },
    ".claude/settings.json": { symlink: "../docs/arch.md" },
    "pkg/AGENTS.override.md": { symlink: "../AGENTS.md" },
    "docs/ok-link.md": { symlink: "arch.md" },
  }, {}, async (name, s) => {
    assert.deepEqual(await summary(s), [
      ".claude/settings.json:(symlink):symlink",
      "CLAUDE.md:(symlink):symlink",
      "pkg/AGENTS.override.md:(symlink):symlink",
    ], name);
  });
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
