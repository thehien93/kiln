import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { after, test } from "node:test";
import { join } from "node:path";
import { GitError, runGit } from "../git/index.ts";
import { commitFiles, cleanup, entry, initBare, tmp } from "../git/test-helpers.ts";
import { ContextError, buildBrief, dirReader, gitBaseReader, loadLessons, loadSkill } from "./index.ts";
import { input } from "./test-fixtures.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

async function kitDir(files: Record<string, string> = { "execute/SKILL.md": "KIT execute skill" }): Promise<string> {
  const dir = await tmp();
  dirs.push(dir);
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(dir, p, ".."), { recursive: true });
    writeFileSync(join(dir, p), text);
  }
  return dir;
}

async function repo() {
  const root = await tmp();
  dirs.push(root);
  const gitDir = await initBare(join(root, "engine.git"));
  const base = await commitFiles(gitDir, {
    // a product repo that carries its own kit/skills must never be used
    kit: { skills: { execute: { "SKILL.md": "PRODUCT REPO kit skill" }, plan: { "SKILL.md": "PRODUCT REPO plan" } } },
    brain: { lessons: { "b.md": "lesson b", "a.md": "lesson a" } },
  });
  // the agent's branch adds an override and edits a lesson
  const head = await commitFiles(gitDir, {
    ".kiln": { skills: { execute: { "SKILL.md": "AGENT OVERRIDE" } } },
    brain: { lessons: { "a.md": "AGENT lesson" } },
  }, { parent: base, branch: "kiln/demo-1" });
  const override = await commitFiles(gitDir, { ".kiln": { skills: { execute: { "SKILL.md": "BASE OVERRIDE" } } } }, { parent: base });
  return { gitDir, base, head, override };
}

test("the default skill comes from the kit, never from a kit/skills folder in the product repo", async () => {
  const { gitDir, base } = await repo();
  const kit = dirReader(await kitDir());
  const skill = await loadSkill(await gitBaseReader(gitDir, base), kit, "execute");
  assert.equal(skill.text, "KIT execute skill");
  assert.equal(skill.source, "kit");
  assert.equal(skill.path, "kit/skills/execute/SKILL.md");
  assert.equal(skill.sha256, createHash("sha256").update("KIT execute skill").digest("hex"));
  // the product repo has kit/skills/plan/SKILL.md at base, the kit does not: that is a missing skill, not a fallback
  await assert.rejects(loadSkill(await gitBaseReader(gitDir, base), kit, "plan"), (e: unknown) => e instanceof ContextError && e.code === "skill_missing");
});

test("the override is read at the base SHA, not from the agent's branch, and reports its source and hash", async () => {
  const { gitDir, base, head, override } = await repo();
  const kit = dirReader(await kitDir());
  const at = await loadSkill(await gitBaseReader(gitDir, override), kit, "execute");
  assert.deepEqual(at, {
    path: ".kiln/skills/execute/SKILL.md", text: "BASE OVERRIDE", source: "override",
    sha256: createHash("sha256").update("BASE OVERRIDE").digest("hex"),
  });
  // at base the agent's later override does not exist; control: at the branch head it does
  assert.equal((await loadSkill(await gitBaseReader(gitDir, base), kit, "execute")).source, "kit");
  assert.equal((await loadSkill(await gitBaseReader(gitDir, head), kit, "execute")).text, "AGENT OVERRIDE");
});

test("an override that exists but is too large is an error, not a fallback to the kit", async () => {
  const root = await tmp();
  dirs.push(root);
  const gitDir = await initBare(join(root, "engine.git"));
  const base = await commitFiles(gitDir, { ".kiln": { skills: { execute: { "SKILL.md": "x".repeat(2000) } } } });
  const read = await gitBaseReader(gitDir, base, 1000);
  await assert.rejects(loadSkill(read, dirReader(await kitDir()), "execute"), (e: unknown) => e instanceof GitError && e.code === "OUTPUT_LIMIT");
});

test("the kit reader: size limit, symlinks that leave the folder, bad names", async () => {
  const outside = await kitDir({ "secret.md": "SECRET" });
  const dir = await kitDir({ "execute/SKILL.md": "ok", "big/SKILL.md": "x".repeat(2000), "real/SKILL.md": "real" });
  symlinkSync(join(outside, "secret.md"), join(dir, "execute", "LEAK.md"));
  symlinkSync(join(outside), join(dir, "linked"));
  symlinkSync(join(dir, "real"), join(dir, "alias")); // a link that stays inside is fine
  const read = dirReader(dir, 1000);
  assert.equal(await read("execute/SKILL.md"), "ok");
  assert.equal(await read("alias/SKILL.md"), "real");
  assert.equal(await read("nope/SKILL.md"), undefined);
  await assert.rejects(read("big/SKILL.md"), (e: unknown) => e instanceof ContextError);
  await assert.rejects(read("execute/LEAK.md"), (e: unknown) => e instanceof ContextError && /outside/.test(e.message));
  await assert.rejects(read("linked/secret.md"), (e: unknown) => e instanceof ContextError && /outside/.test(e.message));
  await assert.rejects(read("../x"), (e: unknown) => e instanceof ContextError);
  await assert.rejects(loadSkill(read, read, "../x"), (e: unknown) => e instanceof ContextError && e.code === "invalid_input");
});

test("lessons come from the base SHA, not from the agent's branch", async () => {
  const { gitDir, base } = await repo();
  const read = await gitBaseReader(gitDir, base);
  const lessons = await loadLessons(read, ["brain/lessons/b.md", "brain/lessons/a.md", "brain/lessons/missing.md"]);
  assert.deepEqual(lessons.map((l) => l.path), ["brain/lessons/a.md", "brain/lessons/b.md"]);
  assert.equal(lessons[0]!.text, "lesson a");
  const skill = await loadSkill(read, dirReader(await kitDir()), "execute");
  const brief = buildBrief(input({ skill, lessons }));
  assert.ok(brief.ok && brief.text.includes("KIT execute skill") && !brief.text.includes("AGENT lesson") && !brief.text.includes("PRODUCT REPO"));
});

test("a missing commit and a bad path are typed errors", async () => {
  const { gitDir, base } = await repo();
  const read = await gitBaseReader(gitDir, base);
  await assert.rejects(read("../../etc/passwd"), (e: unknown) => e instanceof ContextError && e.code === "invalid_input");
  await assert.rejects(gitBaseReader(gitDir, "b".repeat(40)), (e: unknown) => e instanceof ContextError && e.code === "base_unavailable");
  assert.equal(await read("kit/skills/execute"), undefined, "a directory is not a file");
});

test("only a path that is really missing gives undefined; any other git failure propagates", async () => {
  const root = await tmp();
  dirs.push(root);
  const gitDir = await initBare(join(root, "engine.git"));
  const base = await commitFiles(gitDir, { docs: { "My Index.md": "idx" } });
  const read = await gitBaseReader(gitDir, base);
  assert.equal(await read("docs/My Index.md"), "idx", "a space in the path works");
  assert.equal(await read("docs/nope.md"), undefined);
  assert.equal(await read("docs"), undefined, "a directory is not a file");
  await cleanup(gitDir); // the repository disappears: git now fails for a reason that is not "missing"
  await assert.rejects(read(".kiln/skills/execute/SKILL.md"));
});

test("a corrupt tree object is a git failure that propagates, not a missing file", async () => {
  const root = await tmp();
  dirs.push(root);
  const gitDir = await initBare(join(root, "engine.git"));
  const base = await commitFiles(gitDir, { ".kiln": { skills: { execute: { "SKILL.md": "override" } } } });
  const read = await gitBaseReader(gitDir, base);
  assert.equal(await read(".kiln/skills/execute/SKILL.md"), "override");
  const tree = (await runGit(["rev-parse", `${base}^{tree}`], { gitDir })).stdout.toString().trim();
  const obj = join(gitDir, "objects", tree.slice(0, 2), tree.slice(2));
  chmodSync(obj, 0o644);
  writeFileSync(obj, "not a zlib stream");
  await assert.rejects(read(".kiln/skills/execute/SKILL.md"), (e: unknown) => e instanceof GitError);
});

test("a symlink at the override path in the base tree is refused, never read as text or skipped", async () => {
  const root = await tmp();
  dirs.push(root);
  const gitDir = await initBare(join(root, "engine.git"));
  const base = await commitFiles(gitDir, { ".kiln": { skills: { execute: { "SKILL.md": entry("120000", "../../../../etc/passwd") } } } });
  const read = await gitBaseReader(gitDir, base);
  await assert.rejects(read(".kiln/skills/execute/SKILL.md"), (e: unknown) => e instanceof ContextError && /symlink/.test(e.message));
  await assert.rejects(loadSkill(read, dirReader(await kitDir()), "execute"), (e: unknown) => e instanceof ContextError && /symlink/.test(e.message));
});

test("a lesson file over the size limit at base is refused, not cut", async () => {
  const root = await tmp();
  dirs.push(root);
  const gitDir = await initBare(join(root, "engine.git"));
  const base = await commitFiles(gitDir, { "big.md": "x".repeat(2000) });
  const read = await gitBaseReader(gitDir, base, 1000);
  await assert.rejects(read("big.md"), (e: unknown) => e instanceof GitError && e.code === "OUTPUT_LIMIT");
});
