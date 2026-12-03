import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { VerifyResult } from "../contract/index.ts";
import { DossierError, computeProgress, freezeContract, newlyDone, writeProgress } from "./index.ts";
import type { CheckpointFacts } from "./index.ts";
import { PLAN, makeDossier } from "./fixtures.ts";

const pass: VerifyResult = { passed: true, tiers: [{ tier: "V1", status: "pass" }, { tier: "V2", status: "pass" }] };
const failV2: VerifyResult = { passed: false, tiers: [{ tier: "V1", status: "pass" }, { tier: "V2", status: "fail" }] };
const skipV2: VerifyResult = { passed: true, tiers: [{ tier: "V1", status: "pass" }, { tier: "V2", status: "skipped" }] };

function cp(sha: string, steps: string[], over: Partial<CheckpointFacts> = {}): CheckpointFacts {
  return { sha, run_id: `run-${sha}`, declared_steps: steps, has_diff: true, verify: { sha, result: pass }, ...over };
}
const run = (checkpoints: CheckpointFacts[], requiredTiers: ("V1" | "V2" | "V3")[] = ["V1", "V2"]) =>
  computeProgress({ taskId: "wedding-invite#142", plan: PLAN, requiredTiers, checkpoints });
const status = (p: ReturnType<typeof run>) => p.steps.map((s) => `${s.id}:${s.status}`).join(" ");

test("a step is done only with all three conditions of spec 5.5", () => {
  assert.equal(status(run([cp("a", ["plan#1"])])), "plan#1:done plan#2:pending plan#3:pending");
  const cases: [string, CheckpointFacts, string][] = [
    ["not declared", cp("a", []), "plan#1:pending"],
    ["no diff", cp("a", ["plan#1"], { has_diff: false }), "no diff"],
    ["verify did not run", cp("a", ["plan#1"], { verify: null }), "did not run"],
    ["verify failed", cp("a", ["plan#1"], { verify: { sha: "a", result: failV2 } }), "did not pass"],
    ["tier skipped is not a pass", cp("a", ["plan#1"], { verify: { sha: "a", result: skipV2 } }), "did not pass"],
    ["verify of another commit", cp("a", ["plan#1"], { verify: { sha: "zzz", result: pass } }), "different commit"],
    ["unknown step", cp("a", ["plan#9"]), "frozen plan"],
    ["wip step", cp("a", ["wip-crash"]), "frozen plan"],
  ];
  for (const [name, c, why] of cases) {
    const p = run([c]);
    assert.ok(p.steps.every((s) => s.status === "pending"), name);
    if (c.declared_steps.length > 0) assert.match(p.rejected[0]!.reason, new RegExp(why), name);
  }
});

test("only the required quick tiers gate a step", () => {
  const v1only: VerifyResult = { passed: true, tiers: [{ tier: "V1", status: "pass" }, { tier: "V2", status: "skipped" }] };
  assert.equal(status(run([cp("a", ["plan#1"], { verify: { sha: "a", result: v1only } })], ["V1"])), "plan#1:done plan#2:pending plan#3:pending");
  // V4 is not a quick tier: a task requiring V1 and V4 is gated by V1 only
  const p = computeProgress({ taskId: "t", plan: PLAN, requiredTiers: ["V1", "V4"], checkpoints: [cp("a", ["plan#1"], { verify: { sha: "a", result: v1only } })] });
  assert.equal(p.steps[0]!.status, "done");
});

test("a later failing checkpoint does not undo an earlier done step but is reported", () => {
  const p = run([cp("a", ["plan#1"]), cp("b", ["plan#2"], { verify: { sha: "b", result: failV2 } })]);
  assert.equal(status(p), "plan#1:done plan#2:pending plan#3:pending");
  assert.deepEqual(p.head_verify, { sha: "b", passed: false });
  const retry = run([cp("a", ["plan#1"]), cp("b", ["plan#2"], { verify: { sha: "b", result: failV2 } }), cp("c", ["plan#2"])]);
  assert.equal(status(retry), "plan#1:done plan#2:done plan#3:pending");
  assert.deepEqual(retry.head_verify, { sha: "c", passed: true });
});

test("the earliest qualifying checkpoint owns the step, and rebased-away commits stop counting", () => {
  const p = run([cp("a", ["plan#1"]), cp("b", ["plan#1"])]);
  assert.deepEqual(p.steps[0], { id: "plan#1", status: "done", sha: "a", run_id: "run-a" });
  assert.equal(status(run([cp("b", [])])), "plan#1:pending plan#2:pending plan#3:pending");
});

test("newlyDone reports steps that became done", () => {
  const a = run([cp("a", ["plan#1"])]);
  const b = run([cp("a", ["plan#1"]), cp("b", ["plan#2", "plan#3"])]);
  assert.deepEqual(newlyDone(null, a), ["plan#1"]);
  assert.deepEqual(newlyDone(a, b), ["plan#2", "plan#3"]);
  assert.deepEqual(newlyDone(b, b), []);
});

test("writeProgress needs the frozen plan and replaces progress.json atomically", () => {
  const { dossier: d } = makeDossier();
  assert.throws(() => writeProgress(d, []), (e: unknown) => e instanceof DossierError && e.code === "missing");
  freezeContract(d, PLAN, "# contract");
  writeProgress(d, [cp("a", ["plan#1"])]);
  const first = JSON.parse(readFileSync(join(d.root, "progress.json"), "utf8"));
  assert.equal(first.steps[0].status, "done");
  writeProgress(d, [cp("a", ["plan#1"]), cp("b", ["plan#2"])]);
  const second = JSON.parse(readFileSync(join(d.root, "progress.json"), "utf8"));
  assert.equal(second.steps[1].status, "done");
});
