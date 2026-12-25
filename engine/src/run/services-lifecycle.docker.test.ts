import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { lockProjectSlots, startupSlots } from "../scheduler/slots.ts";
import { Store } from "../store/index.ts";
import { ensureVerifyImage } from "../verify/index.ts";
import { docker } from "../workspace/docker-cli.ts";
import { createSlot, listSlots } from "../workspace/index.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { runTask } from "./loop.ts";
import { openCase } from "../../test/run/services-kit.ts";

// A slot with a database service, killed or aborted (#178, AL, AN): the engine's start removes the container, the volume and the network of
// a leftover slot and never touches the slot of a live task; a database service that cannot start is infrastructure and costs no attempt.
let t: TestEnv;
let project: string;
let verifyImage: string;
const dir = mkdtempSync(join(tmpdir(), "kiln-svc-life-"));
before(async () => {
  t = await setupTestEnv();
  project = `t${t.id}`;
  verifyImage = await ensureVerifyImage({ tag: `kiln-verify-test:${t.id}`, labels: t.labels });
}, { timeout: 30 * 60_000 });
after(async () => {
  await docker(["image", "rm", verifyImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await t.cleanup();
  rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

const withDb = (slotId: string) => createSlot({ projectId: project, slotId, mirrorPath: t.mirror, env: { PORT: "3000" }, allowlist: [], image: t.image, labels: t.labels, database: true });
const parts = async (slotId: string): Promise<string[]> => {
  const f = ["--filter", `label=kiln.slot=${project}.${slotId}`, "--filter", `label=kiln.test=${t.id}`];
  const out = [await docker(["ps", "-a", ...f, "--format", "c:{{.Names}}"], { timeoutMs: 60_000 }), await docker(["volume", "ls", ...f, "--format", "v:{{.Name}}"], { timeoutMs: 60_000 }), await docker(["network", "ls", ...f, "--format", "n:{{.Name}}"], { timeoutMs: 60_000 })];
  return out.join("\n").split("\n").filter(Boolean).sort();
};

test("start: the container, volume and network of the database of a killed slot are removed; those of a live slot stay", { timeout: 10 * 60_000 }, async () => {
  t.slotIds.push("s0", "s1");
  await withDb("s0");
  await withDb("s1");
  const live = await parts("s1");
  assert.ok(live.some((p) => p.endsWith(".dbdata")) && live.some((p) => p.endsWith(".db")), `control: a slot with a database has its service and its volume: ${live.join(" ")}`);
  const store = Store.open(join(dir, "db.sqlite"), { clock: () => new Date() });
  try {
    const res = await startupSlots({ store, projectId: project, lock: lockProjectSlots(store, project), labels: t.labels, live: new Set([`${project}/s1`]), report: () => undefined });
    assert.deepEqual([res.destroyed, res.quarantined], [["s0"], []]);
    assert.deepEqual(await parts("s0"), [], "container, volume and network of the killed slot are gone");
    assert.deepEqual(await parts("s1"), live, "the live slot keeps every one of its resources, the database too");
    assert.deepEqual((await listSlots({ labels: t.labels })).map((s) => s.slotId), ["s1"]);
  } finally {
    store.close();
  }
});

test("a database service that does not start is infrastructure: no attempt is used, the slot is removed, and the task is not failed by it", { timeout: 15 * 60_000 }, async () => {
  const c = await openCase(t, verifyImage, {
    n: 20, services: "\n  services: [postgres]",
    open: { runApi: { workspace: { createSlot: async (o) => await createSlot({ ...o, dbImage: "kiln-missing-db-image:none" }) } } },
  });
  try {
    c.rt.deps.sleep = async () => undefined;
    const end = await runTask(c.rt.deps).catch((e: unknown) => ({ status: "threw", detail: String(e) }));
    const task = c.rt.deps.store.getTask(c.id);
    assert.equal(task?.attempts, 0, `no attempt of the agent was used: ${JSON.stringify(end)}`);
    assert.ok((task?.infra ?? 0) >= 1, "it counts as an infrastructure failure");
    assert.notEqual(end?.status, "done");
    assert.deepEqual(await leftovers(t.id).then((l) => l.filter((x) => x.includes(c.slotId))), [], "what the failed create made is removed");
  } finally {
    await c.finish();
  }
});
