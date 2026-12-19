import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { WORKER_SKILLS } from "../guardrails/home-files.ts";

const text = readFileSync(new URL("../../../kit/skills/evaluate/SKILL.md", import.meta.url), "utf8");

function examples(): { title: string; grade: string; body: string }[] {
  const section = text.split(/^## Graded examples$/m)[1];
  assert.ok(section !== undefined, "skill has a Graded examples section");
  return [...section.matchAll(/^### Example (\d+): (accept|reject)\b(.*)\n([\s\S]*?)(?=^### Example |\s*$(?![\s\S]))/gm)].map((m) => ({ title: m[1]!, grade: m[2]!, body: m[4]! }));
}

test("the evaluate skill has 3 to 5 graded examples, at least 2 rejects and 1 accept", () => {
  const ex = examples();
  assert.ok(ex.length >= 3 && ex.length <= 5, `found ${ex.length} examples`);
  assert.ok(ex.filter((e) => e.grade === "reject").length >= 2);
  assert.ok(ex.filter((e) => e.grade === "accept").length >= 1);
  assert.deepEqual(ex.map((e) => e.title), ex.map((_, i) => String(i + 1)));
  for (const e of ex) assert.match(e.body, new RegExp(`Grade: \`${e.grade}\``), `example ${e.title} states its grade`);
});

test("every reject example names a finding with file:line or a repro", () => {
  for (const e of examples().filter((x) => x.grade === "reject")) assert.match(e.body, /`[\w./-]+:\d+`/, `example ${e.title}`);
});

test("the skill forbids editing, Bash and reading the implementer's own account, and has the relaxation check", () => {
  assert.match(text, /no Bash/i);
  assert.match(text, /Never edit, create or delete any file/);
  assert.match(text, /commit messages/);
  assert.match(text, /## Relaxation check/);
  assert.match(text, /no score/i);
});

test("evaluate is not a worker skill: it is never copied into an implementer's home", () => {
  assert.ok(!WORKER_SKILLS.includes("evaluate"));
});

test("the skill states the same decision rule as the loader", () => {
  const decision = text.split(/^## Decision$/m)[1]?.split(/^## /m)[0] ?? "";
  assert.match(decision, /`reject` when any criterion or any AC fails, whatever the severity/);
  assert.match(decision, /at least one failed AC .* or at least one finding/);
  assert.match(decision, /minor findings alone never reject/);
  assert.match(decision, /no `relaxation` finding exists \(of any severity\)/);
  assert.match(decision, /no `critical` or `major` finding is open/);
});
