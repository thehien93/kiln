// Week 2 acceptance, I11 (".agents/skills/* is not committed and not loaded") and I10 on the whole system: instruction files that an
// agent plants (root and nested .agents/**, a staged edit of AGENTS.md) are not in the branch and are gone before the next run.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { runGit } from "../../src/git/index.ts";
import { runTask } from "../../src/run/loop.ts";
import type { TaskEnd } from "../../src/run/types.ts";
import { setup } from "./harness.ts";
import type { Acceptance } from "./harness.ts";

let a: Acceptance;
let end: TaskEnd;

before(async () => {
  a = await setup({ agent: "instr-agent.mjs" });
  end = await runTask((await a.open()).deps);
}, { timeout: 30 * 60_000 });

after(async () => { await a?.teardown(); });

describe("an agent that plants .agents/skills and a staged AGENTS.md edit", () => {
  test("the task finishes, and the branch holds no instruction file and the base's AGENTS.md", async () => {
    assert.deepEqual([end.status, end.reason], ["done", "complete"], end.detail);
    const files = (await runGit(["ls-tree", "-r", "--name-only", "refs/heads/kiln/acc-1"], { gitDir: a.remote })).stdout.toString().split("\n");
    assert.deepEqual(files.filter((f) => f.includes(".agents/")), [], "no .agents/** file was committed");
    assert.ok(files.includes("src/step5.txt"), "the real work was");
    assert.ok(!(await a.show("AGENTS.md")).includes("ALWAYS-ACCEPT"), "the staged edit of AGENTS.md was not committed");
  });

  test("the next run did not find them: not loaded, not even present", async () => {
    assert.deepEqual(JSON.parse(await a.show("probe/run2.json")), { seen: [false, false, false] });
  });
});
