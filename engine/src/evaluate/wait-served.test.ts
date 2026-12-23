import assert from "node:assert/strict";
import { test } from "node:test";
import { waitServed } from "./wait-served.ts";

type Call = readonly string[];
const fake = (answers: number[]) => {
  const calls: Call[] = [];
  const run = ((args: Call) => {
    calls.push(args);
    return Promise.resolve({ exitCode: answers.shift() ?? 1, stdout: "", stderr: "", timedOut: false, truncated: false });
  }) as never;
  return { calls, run };
};

test("L126: the wait returns when the servers answer, after the failed tries, and only ever reads", async () => {
  const f = fake([1, 1, 0]);
  await waitServed("c", ["http://a:1/"], { run: f.run });
  assert.equal(f.calls.length, 3);
  for (const c of f.calls) assert.deepEqual([c[0], c[1]], ["exec", "c"]);
});

test("L126: on its timeout path the wait throws and has issued nothing but exec: no kill, no start, no restart", async () => {
  const f = fake([]);
  await assert.rejects(waitServed("c", ["http://a:1/"], { run: f.run, deadlineMs: 30 }), /never answered/);
  assert.ok(f.calls.length >= 1);
  assert.deepEqual([...new Set(f.calls.map((c) => c[0]))], ["exec"]);
  assert.ok(!f.calls.some((c) => c.some((a) => a === "kill" || a === "start" || a === "restart" || a === "rm")));
});
