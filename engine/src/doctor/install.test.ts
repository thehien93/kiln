import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadProject } from "../contract/load.ts";
import { loadGuardrailPaths } from "../guardrails/kit.ts";
import { installKit, InstallError, TEMPLATES_DIR } from "./install.ts";

const tmp = () => mkdtemp(join(tmpdir(), "kiln-install-"));

test("install copies every template, keeps scripts/verify executable and fills in project.yaml", async () => {
  const dir = await tmp();
  const r = await installKit({ target: dir, id: "my-app", remote: "github.com/acme/my-app", base: "trunk" });
  assert.deepEqual(r.kept, []);
  for (const f of [".kiln/project.yaml", "AGENTS.md", "CLAUDE.md", "ARCHITECTURE.md", "Makefile", "docs/index.md", "scripts/verify", ".kiln/lib/verify.mjs"]) {
    assert.ok(r.created.includes(f), f);
  }
  assert.ok(((await stat(join(dir, "scripts/verify"))).mode & 0o111) !== 0, "scripts/verify is executable");
  const p = loadProject(await readFile(join(dir, ".kiln/project.yaml"), "utf8"), { guardrailGlobs: await loadGuardrailPaths() });
  assert.equal(p.id, "my-app");
  assert.equal(p.repo.remote, "github.com/acme/my-app");
  assert.equal(p.repo.base_branch, "trunk");
  assert.equal(p.repo.path, dir);
});

test("install never overwrites: a second run keeps every file, and an edited file keeps its text", async () => {
  const dir = await tmp();
  await writeFile(join(dir, "AGENTS.md"), "mine\n");
  const first = await installKit({ target: dir });
  assert.deepEqual(first.kept, ["AGENTS.md"]);
  assert.equal(await readFile(join(dir, "AGENTS.md"), "utf8"), "mine\n");
  const second = await installKit({ target: dir });
  assert.deepEqual(second.created, []);
  assert.equal(second.kept.length, first.created.length + 1);
});

test("install does not follow a symlink that is already a template file in the target", async () => {
  const dir = await tmp();
  const outside = join(await tmp(), "victim");
  await writeFile(outside, "safe\n");
  await symlink(outside, join(dir, "AGENTS.md"));
  const r = await installKit({ target: dir });
  assert.ok(r.kept.includes("AGENTS.md"));
  assert.equal(await readFile(outside, "utf8"), "safe\n");
});

test("install refuses a symlinked directory in the target, and writes nothing through it", async () => {
  const dir = await tmp();
  const outside = await tmp();
  await symlink(outside, join(dir, ".kiln"));
  await assert.rejects(installKit({ target: dir }), InstallError);
  await assert.rejects(stat(join(outside, "project.yaml")));
  const file = await tmp();
  await writeFile(join(file, "docs"), "a file where a directory goes");
  await assert.rejects(installKit({ target: file }), InstallError);
});

test("install refuses a target that is a file or a relative path, and bad id, remote or base", async () => {
  const dir = await tmp();
  await writeFile(join(dir, "f"), "x");
  await assert.rejects(installKit({ target: join(dir, "f") }), InstallError);
  await assert.rejects(installKit({ target: "relative" }), InstallError);
  for (const bad of [{ id: "Has Caps" }, { id: "-x" }, { remote: "gitlab.com/a/b" }, { remote: "github.com/a/b\nx" }, { base: "a..b" }, { base: "-x" }]) {
    await assert.rejects(installKit({ target: await tmp(), ...bad }), InstallError, JSON.stringify(bad));
  }
});

test("install refuses a template tree with a symlink, and one whose project.yaml lost the lines it fills in", async () => {
  const templates = await tmp();
  await mkdir(join(templates, ".kiln"));
  await writeFile(join(templates, ".kiln/project.yaml"), "kiln: 1\n");
  await assert.rejects(installKit({ target: await tmp(), templates }), /no longer has the lines/);
  const linked = await tmp();
  await symlink("/etc/passwd", join(linked, "x"));
  await assert.rejects(installKit({ target: await tmp(), templates: linked }), /symlink/);
});

test("the real templates are what TEMPLATES_DIR points to", async () => {
  assert.ok((await stat(join(TEMPLATES_DIR, ".kiln/project.yaml"))).isFile());
});

// A swap of a parent directory for a symlink while install runs (reviewer's race), made deterministic with hooks (L57).
async function swapTo(dir: string, outside: string, name: string): Promise<void> {
  await rename(join(dir, name), join(dir, `${name}.real`));
  await symlink(outside, join(dir, name));
}

test("a swap after the check and before the open is reported in changed, nothing is deleted", async () => {
  const dir = await tmp();
  const outside = await tmp();
  let done = false;
  const r = await installKit({ target: dir, hooks: { beforeOpen: async (rel) => {
    if (rel === "scripts/verify" && !done) { done = true; await swapTo(dir, outside, "scripts"); }
  } } });
  assert.deepEqual(r.changed, ["scripts/verify"]);
  assert.ok(!r.created.includes("scripts/verify"));
  assert.ok((await stat(join(outside, "verify"))).isFile(), "not prevented, not deleted");
});

test("a swap before the check stops the write: nothing lands outside", async () => {
  const dir = await tmp();
  const outside = await tmp();
  let done = false;
  const r = await installKit({ target: dir, hooks: { afterEnsureDir: async (rel) => {
    if (rel === "scripts/verify" && !done) { done = true; await swapTo(dir, outside, "scripts"); }
  } } });
  assert.deepEqual(r.changed, ["scripts/verify"]);
  await assert.rejects(stat(join(outside, "verify")));
});

test("a clean install has no changed files, a symlinked parent of the target is fine, a symlinked target is refused", async () => {
  const real = await tmp();
  const linkParent = await tmp();
  await symlink(real, join(linkParent, "p"));
  await mkdir(join(real, "t"));
  const r = await installKit({ target: join(linkParent, "p", "t") });
  assert.deepEqual(r.changed, []);
  assert.ok(r.created.includes("scripts/verify"));
  await symlink(real, join(linkParent, "q"));
  await assert.rejects(installKit({ target: join(linkParent, "q") }), InstallError);
});

test("a parent directory removed after ensureDir is reported in changed, not thrown", async () => {
  const dir = await tmp();
  let done = false;
  const r = await installKit({ target: dir, hooks: { afterEnsureDir: async (rel) => {
    if (rel === "scripts/verify" && !done) { done = true; await rename(join(dir, "scripts"), join(dir, "scripts.gone")); }
  } } });
  assert.deepEqual(r.changed, ["scripts/verify"]);
});

test("files go to the real path of the target even when a symlink above the target is repointed", async () => {
  const real = await tmp();
  const elsewhere = await tmp();
  const linkParent = await tmp();
  await symlink(real, join(linkParent, "p"));
  await mkdir(join(real, "t"));
  await mkdir(join(elsewhere, "t"));
  let done = false;
  const r = await installKit({ target: join(linkParent, "p", "t"), hooks: { beforeOpen: async () => {
    if (done) return;
    done = true;
    await rename(join(linkParent, "p"), join(linkParent, "p.old"));
    await symlink(elsewhere, join(linkParent, "p"));
  } } });
  assert.deepEqual(r.changed, []);
  assert.ok(r.created.includes("AGENTS.md"));
  assert.ok((await stat(join(real, "t", "AGENTS.md"))).isFile());
  await assert.rejects(stat(join(elsewhere, "t", "AGENTS.md")));
});
