// Week 1 acceptance, kill the agent in the middle (spec 11 exit criteria). The engine's stage timeout stops the agent;
// a background process it left behind keeps writing a file. Killing the engine itself is engine/src/run/kill.docker.test.ts.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { readAllHandoffs } from "../../src/dossier/index.ts";
import { runGit } from "../../src/git/index.ts";
import { runTask } from "../../src/run/loop.ts";
import type { Runtime } from "../../src/run/runtime.ts";
import type { TaskEnd } from "../../src/run/types.ts";
import type { CheckpointRequest } from "../../src/checkpoint/index.ts";
import { REF, setup } from "./harness.ts";
import type { Acceptance } from "./harness.ts";

type Inspect = { writers: number; sizeNow: number; sizeLater: number; diskSha: string };

let a: Acceptance;
let rt: Runtime;
let end: TaskEnd;
let after1: Inspect | undefined;

async function inspect(rt: Runtime): Promise<Inspect> {
  // [a]ppendFileSync does not match the shell that carries this very text.
  const script = "echo $(pgrep -f '[a]ppendFileSync' | wc -l) $(wc -c < /work/bg.log); sleep 1; echo $(wc -c < /work/bg.log) $(sha256sum /work/bg.log | cut -d' ' -f1)";
  const h = await rt.deps.workspace.agentExec({ argv: ["sh", "-c", script], env: {}, stdin: "" });
  let text = "";
  for await (const c of h.stdout) text += Buffer.from(c).toString("utf8");
  await h.exit;
  const [first, second] = text.trim().split("\n").map((l) => l.split(" "));
  return { writers: Number(first![0]), sizeNow: Number(first![1]), sizeLater: Number(second![0]), diskSha: second![1]! };
}

before(async () => {
  a = await setup({ agent: "timeout-agent.mjs" });
  rt = await a.open();
  // 0.4 minutes: long enough for the clone and the agent to start, short enough for a test.
  rt.deps.cfg = { ...rt.deps.cfg, limits: { ...rt.deps.cfg.limits, stage_timeout_min: 0.4 } };
  const ws = rt.deps.workspace;
  rt.deps.workspace = {
    ...ws,
    async checkpoint(req: CheckpointRequest) {
      // Looked at in a finally: the writer assertions below must run whatever the checkpoint or the loop did afterwards.
      try {
        return await ws.checkpoint(req);
      } finally {
        if (req.runId === "r-0001") after1 = await inspect(rt);
      }
    },
  };
  end = await runTask(rt.deps);
}, { timeout: 30 * 60_000 });

after(async () => { await a?.teardown(); });

describe("the agent is killed by the stage timeout in the middle of a run", () => {
  test("the code it wrote is committed and pushed (WIP crash checkpoint), and the next run finishes the task from there", async () => {
    assert.deepEqual([end.status, end.reason], ["done", "complete"], end.detail);
    const runs = rt.deps.store.listRuns("acc#1");
    assert.deepEqual(runs.map((r) => r.outcome), ["timed_out", "finished", "finished"]);
    assert.equal(rt.deps.store.getTask("acc#1")!.infra, 1, "a timeout is infrastructure, counted once");
    const log = (await runGit(["log", "--reverse", "--format=%H %s%n%b", REF], { gitDir: a.remote })).stdout.toString();
    assert.match(log, /kiln: checkpoint r-0001[\s\S]*Kiln-Step: wip-crash[\s\S]*kiln: checkpoint r-0002/);
    const wip = /^([0-9a-f]{40}) kiln: checkpoint r-0001$/m.exec(log)![1]!;
    for (const s of [1, 2, 3]) assert.equal(await a.show(`src/step${s}.txt`, wip), `step ${s}\n`, "run 1's work is on the remote");
    assert.equal(await a.show("src/step5.txt"), "step 5\n");
    const crash = readAllHandoffs(rt.deps.dossier).find((h) => h.handoff.run_id === "r-0001")!.handoff;
    assert.equal(crash.status, "partial", "the engine wrote the crash handoff");
  });

  test("a background process that still writes a file when the agent times out is dead before the checkpoint; the commit is what is on disk", async () => {
    assert.ok(after1 !== undefined, "the checkpoint of run 1 was inspected");
    assert.equal(after1.writers, 0, "no writer process is left");
    assert.equal(after1.sizeLater, after1.sizeNow, "bg.log no longer grows");
    assert.ok(after1.sizeNow > 0, "the writer really ran before it was killed");
    const subjects = (await runGit(["log", "--format=%H %s", REF], { gitDir: a.remote })).stdout.toString();
    const wip = /^([0-9a-f]{40}) kiln: checkpoint r-0001$/m.exec(subjects)![1]!;
    const committed = await a.show("bg.log", wip);
    assert.equal(createHash("sha256").update(committed).digest("hex"), after1.diskSha, "what the commit holds is what was on disk after it");
    assert.equal(await a.show("bg.log"), committed, "run 2 and its checkpoint did not see the writer either");
  });
});
