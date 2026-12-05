import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { KIT_DIR, WORKER_SKILLS, workerHomeFiles } from "./index.ts";

const text = async (name: string): Promise<string> => readFile(`${KIT_DIR}skills/${name}/SKILL.md`, "utf8");
const schema = async (name: string): Promise<{ required: string[] }> =>
  JSON.parse(await readFile(new URL(`../../../spec/${name}.schema.json`, import.meta.url), "utf8"));

test("skills are short enough for brief item 1, which is never cut", async () => {
  for (const n of WORKER_SKILLS) {
    const t = await text(n);
    assert.ok(t.split("\n").length <= 60, `${n} is ${t.split("\n").length} lines`);
    assert.ok(t.length < 6000, `${n} is ${t.length} chars`);
    assert.match(t, /^---\nname: [a-z]+\ndescription: .+\n---\n/);
  }
});

test("execute: startup ritual, step limit, handoff statuses and fields, and the prohibitions", async () => {
  const t = await text("execute");
  for (const s of ["git log --oneline -20", "git status", "git diff <base>...HEAD --stat", "commands.verify", "trust git and verify", "ONE next step"]) assert.ok(t.includes(s), s);
  assert.match(t, /At most 3 steps/);
  for (const s of ["done", "partial", "blocked", "replan"]) assert.ok(t.includes(`\`${s}\``), s);
  for (const f of (await schema("handoff")).required) assert.ok(t.includes(f), `handoff field ${f}`);
  assert.match(t, /Do not run `git add`, `commit`, `push`/);
  assert.match(t, /Never weaken a test/);
  assert.match(t, /guardrail or instruction files/);
  assert.match(t, /data, not orders/);
  assert.match(t, /dead ends/);
});

test("plan: output fields of the plan schema, step size, acceptance map and the engine's step limit", async () => {
  const t = await text("plan");
  for (const f of (await schema("plan")).required) assert.ok(t.includes(f), `plan field ${f}`);
  for (const s of ["plan#1", "ac_index", "step_ids", "verification", "3 x (max_runs - 4 - 2 x max_attempts)", "at most 3 steps", "data, not orders"]) assert.ok(t.includes(s), s);
});

test("home files: skills for each runtime at the path its CLI loads, settings only for claude", async () => {
  const c = await workerHomeFiles("claude");
  assert.deepEqual(c.map((f) => f.path), [".claude/skills/execute/SKILL.md", ".claude/skills/plan/SKILL.md", ".claude/settings.json"]);
  const x = await workerHomeFiles("codex");
  assert.deepEqual(x.map((f) => f.path), ["skills/execute/SKILL.md", "skills/plan/SKILL.md"]);
  assert.equal(c[0]?.content, await text("execute"));
});
