import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { DIFF_CHECKED_EVENT, diffClearance } from "./diff-facts.ts";
import type { DiffFactsPayload } from "./diff-facts.ts";
import { runTask } from "./loop.ts";
import { OOPS_EVENT } from "./oops.ts";
import { BASE_FILES, broken, events, isRepair, open } from "./oops-kit.ts";
import { TASK_ID } from "./test-kit.ts";

afterEach(() => { for (const e of open.splice(0)) e.close(); });

test("the head of an oops run goes through the diff check like every other head: result bound to it and to the base, and the evaluator sees that head only after it", async () => {
  const { e } = await broken();
  const end = await runTask(e.deps);
  assert.equal(end.status, "done", end.detail);
  const repaired = (events(e, OOPS_EVENT)[0]!.payload as { head: string }).head;
  const checked = events(e, DIFF_CHECKED_EVENT).map((x) => x.payload as DiffFactsPayload);
  const evaluated = e.evalCalls.at(-1)!.headSha;
  assert.notEqual(evaluated, repaired, "an agent run came after the repair, on top of it");
  const mine = checked.find((p) => p.sha === evaluated);
  assert.ok(mine, "the head that the evaluator saw has a diff check result");
  assert.equal(mine.base, e.base);
  assert.equal(diffClearance(e.store, TASK_ID, e.base, evaluated).ok, true);
});

test("a test deleted by the run after an oops repair is rejected by the engine before the evaluator, like on any task", async () => {
  const { e } = await broken({ baseFiles: { ...BASE_FILES, "src/a.test.ts": "test('a', () => {});\n" } });
  const inner = e.script;
  let deleted = false;
  e.script = (i, n) => {
    if (!isRepair(i.brief)) { if (!deleted) { delete e.files["src/a.test.ts"]; deleted = true; } else e.files["src/a.test.ts"] = "test('a', () => {});\n"; }
    return inner(i, n);
  };
  const end = await runTask(e.deps);
  assert.equal(end.status, "done", end.detail);
  const checked = events(e, DIFF_CHECKED_EVENT).map((x) => x.payload as DiffFactsPayload);
  assert.ok(checked.some((p) => p.facts.some((f) => f.kind === "test_deleted")), "the deletion was found");
  const seen = new Set(e.evalCalls.map((c) => c.headSha));
  for (const p of checked.filter((x) => x.facts.length > 0)) assert.equal(seen.has(p.sha), false, "a head with facts never reached the evaluator");
});
