// Week 2 acceptance, spec 7.4 rule 2 on the whole system: before each spawn the engine kills every process, runs `setup` with a throwaway
// HOME, kills again, rebuilds HOME and puts instruction files back to the assigned SHA. Here `setup` itself plants AGENTS.md, CLAUDE.md and
// AGENTS.override.md (and stages them), a HOME file and a daemon, and the run before leaves a daemon. A failing `setup` is also real here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { runTask } from "../../src/run/loop.ts";
import type { Runtime } from "../../src/run/runtime.ts";
import type { TaskEnd } from "../../src/run/types.ts";
import { setup } from "./harness.ts";
import type { Acceptance } from "./harness.ts";

type Seen = { run: number; briefHasSetupLog: boolean; agentsPlanted: boolean; claudeMdPlanted: boolean; overrideExists: boolean; setupDaemonAlive: boolean; leftoverDaemonAlive: boolean; homeSettingsPlanted: boolean };
let a: Acceptance;
let rt: Runtime;
let end: TaskEnd;

before(async () => {
  a = await setup({ agent: "plants-agent.mjs", setup: "sh tools/plant.sh", extra: { "tools/plant.sh": ["100755", readFileSync(new URL("./plant.sh", import.meta.url), "utf8")] } });
  rt = await a.open();
  end = await runTask(rt.deps);
}, { timeout: 40 * 60_000 });

after(async () => { await a?.teardown(); });

const seen = async (n: number): Promise<Seen> => JSON.parse(await a.show(`probe/run${n}.json`)) as Seen;

describe("setup plants instruction files, a HOME file and a daemon, and breaks once", () => {
  test("the task ends done, and the failing setup cost one attempt (it passes on base, so it was the head's)", () => {
    assert.deepEqual([end.status, end.reason], ["done", "complete"], end.detail);
    assert.equal(rt.deps.store.getTask("acc#1")!.attempts, 1);
  });

  test("a setup that fails before a spawn, in a real container: the next run starts with its log", async () => {
    assert.equal((await seen(2)).briefHasSetupLog, true);
    assert.equal((await seen(1)).briefHasSetupLog, false);
  });

  test("the agent of run 3 finds the base's AGENTS.md, no CLAUDE.md or AGENTS.override.md from setup, no HOME file of setup", async () => {
    const s = await seen(3);
    assert.equal(s.agentsPlanted, false, "the put: a changed instruction file is back to the assigned SHA");
    assert.equal(s.overrideExists, false, "the drop: a planted instruction file the SHA does not have is removed");
    assert.equal(s.claudeMdPlanted, false);
    assert.equal(s.homeSettingsPlanted, false);
  });

  test("the daemon of setup is dead before the spawn, and the daemon of the run before is dead before setup starts", async () => {
    const s = await seen(3);
    assert.equal((await a.show("probe/setup-daemon-started.txt")).trim().split("\n").at(-1), "alive", "control: the daemon of setup was running when setup ended");
    assert.equal(s.setupDaemonAlive, false, "the kill after setup");
    assert.equal(s.leftoverDaemonAlive, false);
    assert.equal((await a.show("probe/setup-saw-daemon.txt")).trim().split("\n").at(-1), "none", "the kill before setup: setup did not see the daemon of run 2");
  });
});
