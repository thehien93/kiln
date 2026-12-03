import assert from "node:assert/strict";
import { after, test } from "node:test";
import { join } from "node:path";
import { GitError } from "../git/index.ts";
import { commitFiles, cleanup, initBare, tmp } from "../git/test-helpers.ts";
import { ContextError, buildBrief, gitBaseReader, loadLessons, loadSkill } from "./index.ts";
import { input } from "./test-fixtures.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

async function repo() {
  const root = await tmp();
  dirs.push(root);
  const gitDir = await initBare(join(root, "engine.git"));
  const base = await commitFiles(gitDir, {
    kit: { skills: { execute: { "SKILL.md": "BASE kit execute skill" } } },
    brain: { lessons: { "b.md": "lesson b", "a.md": "lesson a" } },
  });
  // the agent's branch rewrites the skill and adds an override and a lesson
  const head = await commitFiles(gitDir, {
    kit: { skills: { execute: { "SKILL.md": "AGENT EDITED skill" } } },
    ".kiln": { skills: { execute: { "SKILL.md": "AGENT OVERRIDE" } } },
    brain: { lessons: { "a.md": "AGENT lesson" } },
  }, { parent: base, branch: "kiln/demo-1" });
  return { gitDir, base, head };
}

test("skills and lessons come from the base SHA, not from the agent's branch", async () => {
  const { gitDir, base, head } = await repo();
  const read = await gitBaseReader(gitDir, base);
  const skill = await loadSkill(read, "execute");
  assert.deepEqual(skill, { path: "kit/skills/execute/SKILL.md", text: "BASE kit execute skill" });
  const lessons = await loadLessons(read, ["brain/lessons/b.md", "brain/lessons/a.md", "brain/lessons/missing.md"]);
  assert.deepEqual(lessons.map((l) => l.path), ["brain/lessons/a.md", "brain/lessons/b.md"]);
  assert.equal(lessons[0]!.text, "lesson a");

  const brief = buildBrief(input({ skill, lessons }));
  assert.ok(brief.ok && brief.text.includes("BASE kit execute skill") && !brief.text.includes("AGENT EDITED") && !brief.text.includes("AGENT lesson"));

  // control: the same loader at the branch head would see the override, so the test can tell the two apart
  const atHead = await loadSkill(await gitBaseReader(gitDir, head), "execute");
  assert.equal(atHead.text, "AGENT OVERRIDE");
});

test("a missing skill, a missing commit and a bad path are typed errors", async () => {
  const { gitDir, base } = await repo();
  const read = await gitBaseReader(gitDir, base);
  await assert.rejects(loadSkill(read, "plan"), (e: unknown) => e instanceof ContextError && e.code === "skill_missing");
  await assert.rejects(loadSkill(read, "../x"), (e: unknown) => e instanceof ContextError && e.code === "invalid_input");
  await assert.rejects(read("../../etc/passwd"), (e: unknown) => e instanceof ContextError && e.code === "invalid_input");
  await assert.rejects(gitBaseReader(gitDir, "b".repeat(40)), (e: unknown) => e instanceof ContextError && e.code === "base_unavailable");
  assert.equal(await read("kit/skills/execute"), undefined, "a directory is not a file");
});

test("a file over the size limit at base is refused, not cut", async () => {
  const root = await tmp();
  dirs.push(root);
  const gitDir = await initBare(join(root, "engine.git"));
  const base = await commitFiles(gitDir, { "big.md": "x".repeat(2000) });
  const read = await gitBaseReader(gitDir, base, 1000);
  await assert.rejects(read("big.md"), (e: unknown) => e instanceof GitError && e.code === "OUTPUT_LIMIT");
});
