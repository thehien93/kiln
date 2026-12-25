import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { afterEach, test } from "node:test";
import { commitFiles } from "../git/test-helpers.ts";
import { patchId } from "../git/index.ts";
import { ENGINE, PROJECT, rig, sha } from "../reconciler/testkit.ts";
import { reconcileTick } from "../reconciler/tick.ts";
import { refTip } from "./facts.ts";
import { runTask } from "./loop.ts";
import { REF, TASK_ID, handoffOf, makeEnv, resultOf } from "./test-kit.ts";
import type { Env, Script } from "./test-kit.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });
const BRANCH = REF.replace("refs/heads/", "");

/** Both sides of spec 4.6: the loop writes `patchId` in `eval.verdict`; the real reconciler duty compares it with the merge commit's, read by the same git function. */
async function mergeOutcome(squash: (e: Env, head: string) => Promise<string>): Promise<{ acVerifiedPatchId?: string; acMismatch?: boolean } | undefined> {
  const e = await makeEnv({ steps: 3 });
  open.push(e);
  const finishAll: Script = (i) => resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) });
  e.script = finishAll;
  assert.equal((await runTask(e.deps)).status, "done");
  const head = (await refTip(e.git.engineGit, REF))!;
  const mergeSha = await squash(e, head);
  const verified = (): string | undefined => {
    const v = e.store.listEvents(TASK_ID).filter((x) => x.type === "eval.verdict").at(-1)?.payload;
    return typeof v === "object" && v !== null && "patchId" in v && typeof v.patchId === "string" ? v.patchId : undefined;
  };
  const r = rig({ patchIds: { verified, ofMerge: async (m) => await patchId(e.git.engineGit, e.deps.cfg.baseSha, m) } });
  try {
    r.task(TASK_ID, "AWAIT_HUMAN", { claimed: true, pr: 101 });
    r.store.beginPush(PROJECT, REF, sha(2));
    r.store.promotePush(PROJECT, REF);
    r.github.addPr({ headRef: BRANCH, state: "closed", mergedAt: "2026-12-01T00:00:00Z", mergeSha, mergedBy: ENGINE, headSha: sha(2) });
    await reconcileTick(r.deps);
    return r.store.listEvents(TASK_ID).find((x) => x.type === "task.merged")?.payload as { acVerifiedPatchId?: string; acMismatch?: boolean } | undefined;
  } finally {
    r.cleanup();
  }
}

test("a squash merge with the verified content is a match: the verdict's patch-id equals the merge commit's", async () => {
  const p = await mergeOutcome(async (e, head) => {
    const tree = execFileSync("git", ["--git-dir", e.git.engineGit, "rev-parse", `${head}^{tree}`]).toString().trim();
    return execFileSync("git", ["--git-dir", e.git.engineGit, "-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-p", e.deps.cfg.baseSha, "-m", "squash"]).toString().trim();
  });
  assert.match(p?.acVerifiedPatchId ?? "", /^[0-9a-f]{40}$/);
  assert.equal(p?.acMismatch, undefined);
});

test("a merge with other content is a mismatch: no verified id on the record, a flag instead", async () => {
  const p = await mergeOutcome(async (e) => await commitFiles(e.git.engineGit, { "a.txt": "one\n", "other.txt": "not what was verified\n" }, { parent: e.deps.cfg.baseSha, message: "squash" }));
  assert.equal(p?.acVerifiedPatchId, undefined);
  assert.equal(p?.acMismatch, true);
});
