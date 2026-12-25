// Week 2 acceptance, spec 7.4 rule 2a and 2c on the whole system: before each spawn the engine kills every process, runs `setup`, and kills
// again. Here `setup` plants only a daemon (it changes no file that the engine reads, so nothing else can restart the container), and the
// run before leaves another one. A control shows the daemon of `setup` alive when `setup` ends.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { runTask } from "../../src/run/loop.ts";
import type { TaskEnd } from "../../src/run/types.ts";
import { setup } from "./harness.ts";
import type { Acceptance } from "./harness.ts";

let a: Acceptance;
let end: TaskEnd;
before(async () => {
  a = await setup({ agent: "daemon-agent.mjs", setup: "sh tools/daemon-setup.sh", extra: { "tools/daemon-setup.sh": ["100755", readFileSync(new URL("./daemon-setup.sh", import.meta.url), "utf8")] } });
  const rt = await a.open();
  end = await runTask(rt.deps);
}, { timeout: 40 * 60_000 });
after(async () => { await a?.teardown(); });

describe("a daemon of setup and a daemon of the run before", () => {
  test("the task ends done in two runs", () => {
    assert.deepEqual([end.status, end.reason], ["done", "complete"], end.detail);
  });

  test("the daemon of setup is dead before the spawn, and the daemon of the run before is dead too", async () => {
    const s = JSON.parse(await a.show("probe/run2.json")) as { setupDaemonAlive: boolean; leftoverDaemonAlive: boolean };
    assert.equal((await a.show("probe/setup-daemon-started.txt")).trim().split("\n").at(-1), "alive", "control: the daemon was running when setup ended");
    assert.equal(s.setupDaemonAlive, false, "the kill after setup");
    assert.equal(s.leftoverDaemonAlive, false, "the kill before setup");
  });
});
