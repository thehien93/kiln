import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { patchId } from "../git/index.ts";
import { refTip } from "./facts.ts";
import { runTask } from "./loop.ts";
import { REF, TASK_ID, handoffOf, makeEnv, resultOf, verdictOf } from "./test-kit.ts";
import type { Env, Script } from "./test-kit.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
const finishAll = ((i) => resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) })) as Script;
const verdictEvents = (e: Env) => e.store.listEvents(TASK_ID).filter((x) => x.type === "eval.verdict").map((x) => x.payload as { decision: string; headSha: string; patchId?: string });

test("the accepting `eval.verdict` carries the patch-id of base..head, computed from git; a reject carries none", async () => {
  const e = await makeEnv({ steps: 3 });
  open.push(e);
  e.script = finishAll;
  e.evalScript = (sha, n) => ({ kind: "verdict", healthchecks: 1, cleanupFailed: false, verdict: n === 1 ? verdictOf(sha, "reject", [{ criterion: "functional", severity: "critical", file: "a.ts", line: 1, description: "x", repro: "y" }]) : verdictOf(sha, "accept") });
  const end = await runTask(e.deps);
  assert.equal(end.status, "done", end.detail);
  const [rejected, accepted] = verdictEvents(e);
  assert.equal(rejected!.decision, "reject");
  assert.equal(rejected!.patchId, undefined);
  const head = (await refTip(e.git.engineGit, REF))!;
  assert.equal(accepted!.headSha, head);
  assert.match(accepted!.patchId ?? "", /^[0-9a-f]{40}$/);
  assert.equal(accepted!.patchId, await patchId(e.git.engineGit, e.deps.cfg.baseSha, head));
});

test("a patch-id that cannot be computed is infrastructure: the accept is not recorded without it", async () => {
  const e = await makeEnv({ steps: 3 });
  open.push(e);
  e.script = finishAll;
  e.deps.cfg = { ...e.deps.cfg, baseSha: "0".repeat(40) };
  const end = await runTask(e.deps);
  assert.notEqual(end.status, "done");
  assert.equal(verdictEvents(e).filter((v) => v.decision === "accept").length, 0);
  assert.notEqual(e.store.getTask(TASK_ID)!.status, "PR_OPEN");
});
