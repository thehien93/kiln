import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { patchId, runGit } from "../git/index.ts";
import { entry, plainGit, writeExec } from "../git/test-helpers.ts";
import type { Files } from "../git/test-helpers.ts";
import { gitPatchIds } from "./patch-ids.ts";
import { Repo } from "./ports-testkit.ts";
import { rig } from "./testkit.ts";

const BIG = Array.from({ length: 40 }, (_, i) => `line ${i} of a file that is long enough to be a rename\n`).join("");

/** `ofMerge` of a squash merge must equal the patch-id of the diff the evaluator accepted (base to head), for each kind of change. */
const CASES: Record<string, { base: Files; head: Files }> = {
  squash: { base: { "a.txt": "one\n" }, head: { "a.txt": "one\ntwo\n" } },
  rename: { base: { "old.txt": BIG }, head: { "new.txt": BIG } },
  whitespace: { base: { "a.py": "if x:\n  y\n" }, head: { "a.py": "if x:\n    y\n" } },
  binary: { base: { "b.bin": Buffer.from([0, 1, 2, 3, 0, 255]) }, head: { "b.bin": Buffer.from([0, 1, 2, 9, 0, 255, 0]) } },
  "mode change": { base: { "run.sh": "echo\n" }, head: { "run.sh": entry("100755", "echo\n") } },
  crlf: { base: { "a.txt": "a\nb\n" }, head: { "a.txt": "a\r\nb\r\n" } },
};

for (const [name, c] of Object.entries(CASES)) {
  test(`the patch-id of the squash merge equals the verified one: ${name}`, async () => {
    const repo = await new Repo().init();
    const r = rig();
    const base = await repo.commit("base", c.base);
    const head = await repo.commit("head", c.head, { parent: base, branch: "feature" });
    const merge = await repo.commit("squash", c.head, { parent: base });
    const want = await patchId(repo.dir, base, head);
    assert.ok(want !== null, "the change is not empty");
    assert.equal(await gitPatchIds({ store: r.store, gitDir: repo.dir }).ofMerge(merge), want);
    r.cleanup();
    await repo.done();
  });
}

test("whitespace counts: two changes that differ only in whitespace have different ids (the verbatim form)", async () => {
  const repo = await new Repo().init();
  const r = rig();
  const base = await repo.commit("base", { "a.py": "if x:\n  y\n" });
  const m1 = await repo.commit("m1", { "a.py": "if x:\n    y\n" }, { parent: base });
  const m2 = await repo.commit("m2", { "a.py": "if x:\n      y\n" }, { parent: base, branch: "other" });
  const ids = gitPatchIds({ store: r.store, gitDir: repo.dir });
  assert.notEqual(await ids.ofMerge(m1), await ids.ofMerge(m2));
  r.cleanup();
  await repo.done();
});

test("a base that is itself a merge commit: the diff is against the first parent and equals the verified one", async () => {
  const repo = await new Repo().init();
  const r = rig();
  const c0 = await repo.commit("c0", { "a.txt": "a\n" });
  const side = await repo.commit("side", { "a.txt": "a\n", "s.txt": "s\n" }, { parent: c0, branch: "side" });
  const tree = (await runGit(["rev-parse", `${side}^{tree}`], { gitDir: repo.dir })).stdout.toString().trim();
  const mg = (await runGit(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit-tree", tree, "-p", c0, "-p", side, "-m", "merge"], { gitDir: repo.dir, env: { GIT_AUTHOR_DATE: "2026-03-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-03-01T00:00:00Z" } })).stdout.toString().trim();
  await repo.forcePoint("main", mg);
  const files = { "a.txt": "a\nmore\n", "s.txt": "s\n" };
  const head = await repo.commit("head", files, { parent: mg, branch: "feature" });
  const merge = await repo.commit("squash", files, { parent: mg });
  const ids = gitPatchIds({ store: r.store, gitDir: repo.dir });
  assert.equal(await ids.ofMerge(merge), await patchId(repo.dir, mg, head));
  // A merge commit that IS the merged commit has two parents: the first parent is the one that counts.
  assert.equal(await ids.ofMerge(mg), await patchId(repo.dir, c0, mg));
  r.cleanup();
  await repo.done();
});

test("a repository with hostile attributes and config: textconv, an external diff and a filter run nothing, and the id is the same as in a plain repository", async () => {
  const scripts = mkdtempSync(join(tmpdir(), "kiln-hostile-"));
  const marker = join(scripts, "ran");
  const script = join(scripts, "evil.sh");
  await writeExec(script, `#!/bin/sh\ntouch '${marker}'\ncat "$1" 2>/dev/null\n`);
  const build = async (hostile: boolean): Promise<{ repo: Repo; base: string; merge: string }> => {
    const repo = await new Repo().init();
    if (hostile) {
      for (const [k, v] of [["diff.evil.textconv", script], ["diff.evil.command", script], ["diff.external", script], ["filter.evil.clean", script], ["filter.evil.smudge", script]] as const) {
        await runGit(["config", k, v], { gitDir: repo.dir });
      }
    }
    const base = await repo.commit("base", { "a.txt": "1\n" });
    const merge = await repo.commit("squash", { "a.txt": "2\n", ".gitattributes": "* diff=evil filter=evil\n" }, { parent: base });
    return { repo, base, merge };
  };
  const bad = await build(true);
  const plain = await build(false);
  const r = rig();
  // Positive control: plain git with this repository's own config does run the hostile program.
  await plainGit([`--git-dir=${bad.repo.dir}`, "diff", "--ext-diff", "--textconv", bad.base, bad.merge], {}).catch(() => "");
  assert.ok(existsSync(marker), "the control: unguarded git runs the hostile program");
  rmSync(marker);
  const got = await gitPatchIds({ store: r.store, gitDir: bad.repo.dir }).ofMerge(bad.merge);
  assert.ok(!existsSync(marker), "nothing ran");
  assert.equal(got, await gitPatchIds({ store: r.store, gitDir: plain.repo.dir }).ofMerge(plain.merge));
  assert.match(got ?? "", /^[0-9a-f]{40}$/);
  r.cleanup();
  await bad.repo.done();
  await plain.repo.done();
  rmSync(scripts, { recursive: true, force: true });
});
