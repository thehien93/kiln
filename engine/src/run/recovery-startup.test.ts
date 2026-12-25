import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { reserveWithBudget } from "../budget/index.ts";
import { Store } from "../store/index.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import { openRuntime } from "./runtime.ts";

const PROJECT = `kiln: 1
id: krun
repo: { path: /x, base_branch: main }
commands: { setup_install: make -f Makefile setup-install, setup_generate: make -f Makefile setup-generate, start: make start, healthcheck: make health, verify: scripts/verify }
workspace: { ports: { app: 3000 } }
agents: { implement: { runtime: claude, model: claude-opus-4-5 }, evaluate: { runtime: claude, model: claude-sonnet-4-5 } }
`;
const task = (n: number): string => `task_id: "krun#${n}"\ntype: feature\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A\nverification:\n  required: [V1]\nreadiness: ready\n`;

test("`kiln run` start-up: it holds run:<task> itself and still recovers its own crashed run; the run of another task of the project is left alone", async () => {
  const fixture = await buildFixture({ ".kiln/project.yaml": PROJECT });
  const dir = mkdtempSync(join(tmpdir(), "kiln-start-"));
  const taskFile = join(dir, "task.yaml");
  writeFileSync(taskFile, task(1));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const other = Store.open(join(home, "kiln.sqlite"), { clock: () => new Date() });
  other.createTask({ id: "krun#1", project: "krun", maxRuns: 5 });
  other.createTask({ id: "krun#2", project: "krun", maxRuns: 5 });
  const busy = other.acquireTaskLock("run:krun#2"); // another `kiln run`, alive
  const rt = await openRuntime({
    taskFile, repo: fixture.project.engineGit, baseBranch: "main", home, env: { ANTHROPIC_API_KEY: "k-0123456789" },
    recoverSlots: { list: async () => [], destroy: async () => undefined },
  });
  const reserve = (taskId: string) => {
    const r = reserveWithBudget({ store: other, limits: rt.deps.cfg.limits, project: "krun", taskId, role: "implement", now: new Date(), activeSwitch: () => undefined });
    assert.ok(r.allowed, "a run is open for the recovery to find");
    return r.run;
  };
  try {
    const mine = reserve("krun#1");
    const theirs = reserve("krun#2");
    const report = await rt.deps.startup();
    assert.deepEqual(report.outcomes.map((o) => [o.runId, o.action]).sort(), [[mine.id, "unassigned"], [theirs.id, "skipped"]]);
    assert.notEqual(other.getRun(mine.id)!.endedAt, null, "its own run is closed");
    assert.equal(other.getRun(theirs.id)!.endedAt, null, "the other task's run is still open");
  } finally {
    rt.close();
    other.releaseTaskLock(busy);
    other.close();
    await fixture.cleanup();
  }
});
