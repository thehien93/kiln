import type { Slot } from "../workspace/index.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { reserveWithBudget } from "../budget/index.ts";
import { recordAssignment } from "../checkpoint/index.ts";
import { cleanup, commitFiles, initBare, tmp } from "../git/test-helpers.ts";
import { Store, StoreError } from "../store/index.ts";
import { move } from "./transition.ts";
import { openRuntime } from "./runtime.ts";
import { readFileSync } from "node:fs";

// The fence of the loop, shown through `openRuntime` itself (not through the test-kit's own wiring): a worker whose right to write is
// gone writes nothing through ANY of the paths the runtime builds. A path that was handed the raw store would write here.
const TEMPLATE = readFileSync(new URL("../../../kit/templates/.kiln/project.yaml", import.meta.url), "utf8").replace("id: replace-me", "id: demo").replace("REPLACE-WITH-CODEX-MODEL-ID", "gpt-5.1-codex").replace("REPLACE-WITH-CLAUDE-MODEL-ID", "claude-sonnet-4-5").replace(/^repo:.*$/m, "repo: { path: /x, base_branch: main }");
const TASK = `task_id: "demo#1"\ntype: feature\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A\nverification:\n  required: [V1]\nreadiness: ready\n`;
const dirs: string[] = [];
after(() => cleanup(...dirs));
const lost = (e: unknown): boolean => e instanceof StoreError && e.code === "LEASE_LOST";
const SHA = "a".repeat(40);

async function open() {
  const root = await tmp();
  dirs.push(root);
  const source = await initBare(join(root, "source.git"));
  await commitFiles(source, { "package.json": "{}\n", ".kiln": { "project.yaml": TEMPLATE } }, { branch: "main" });
  writeFileSync(join(root, "task.yaml"), TASK);
  const raw = Store.open(join(root, "own.sqlite"), { clock: () => new Date() });
  raw.createTask({ id: "demo#1", project: "demo", maxRuns: 5 });
  const ref = "refs/heads/kiln/demo-1";
  let right = true;
  const rt = await openRuntime({
    taskFile: join(root, "task.yaml"), repo: source, baseBranch: "main", home: join(root, "home"), env: { OPENAI_API_KEY: "k-0123456789", ANTHROPIC_API_KEY: "k-9876543210" },
    codexPricing: { inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 2 },
    store: raw, slot: { projectId: "demo", slotId: "s1", ports: { app: 3000 }, runner: { name: "r" }, key: "demo.s1" } as unknown as Slot, write: (fn) => { if (!right) throw new StoreError("LEASE_LOST", "the lease is gone"); return fn(); },
    recoverSlots: { list: async () => [], destroy: async () => undefined },
  });
  const reserved = reserveWithBudget({ store: raw, limits: rt.deps.cfg.limits, project: "demo", taskId: "demo#1", role: "implement", now: new Date(), activeSwitch: () => undefined });
  assert.ok(reserved.allowed, "a run is open for the recovery to find");
  const run = reserved.run;
  recordAssignment(raw, "demo#1", run.id, { projectId: "demo", slotId: "s1", runLabel: "r-0001", role: "implement", attempt: 1, agent: { runtime: "claude", model: "m" }, assignedSha: SHA, ref });
  return { raw, rt, run, source, lose: () => { right = false; } };
}
const snapshot = (raw: Store, run: number) => JSON.stringify([raw.listEvents("demo#1").length, raw.getTask("demo#1")!.status, raw.getRun(run)!.endedAt, raw.listHandoffs("demo#1").length]);

test("once the lease is gone nothing is written through the transition, the start-up recovery or the push of the runtime", async () => {
  const { raw, rt, run, source, lose } = await open();
  try {
    lose();
    const before = snapshot(raw, run.id);
    await assert.rejects(async () => move(rt.deps, "readiness-ok"), lost);
    const report = await rt.deps.startup();
    const failed = report.outcomes.find((o) => o.runId === run.id);
    assert.equal(failed?.action, "failed", "the recovery of the crashed run failed on its first write");
    assert.ok(lost((failed as { error?: unknown }).error), "because the lease is gone");
    const base = rt.deps.cfg.baseSha;
    await assert.rejects(() => rt.deps.workspace.push({ project: "demo", taskId: "demo#1", runId: "r-push", role: "implement", assignedSha: base, ref: "refs/heads/kiln/demo-1", handoff: null, push: { remoteUrl: source, base, scanner: rt.deps.scanner } } as never, base), lost);
    assert.equal(snapshot(raw, run.id), before, "no event, no state change, no closed run, no handoff");
    assert.equal(raw.getRun(run.id)!.endedAt, null);
  } finally {
    rt.close();
    raw.close();
  }
});

test("with the lease held the same recovery writes (the test above is not green because the recovery cannot run)", async () => {
  const { raw, rt, run } = await open();
  try {
    const report = await rt.deps.startup();
    const out = report.outcomes.find((o) => o.runId === run.id);
    assert.notEqual(out?.action, "failed", JSON.stringify(out, (_k, v) => (v instanceof Error ? v.message : v)));
    assert.notEqual(raw.getRun(run.id)!.endedAt, null);
  } finally {
    rt.close();
    raw.close();
  }
});
