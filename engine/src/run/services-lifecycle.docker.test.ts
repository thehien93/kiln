import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
import { MISSING_DB_IMAGE, openCase } from "../../test/run/services-kit.ts";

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

test("start: what a slot killed in the middle of its create left (network and database container, no template yet) is removed, and a live slot beside it keeps everything", { timeout: 10 * 60_000 }, async () => {
  t.slotIds.push("s0", "s1");
  await withDb("s1");
  const live = await parts("s1");
  assert.ok(live.some((p) => p.endsWith(".dbdata")) && live.some((p) => p.endsWith(".db")), `control: a slot with a database has its service and its volume: ${live.join(" ")}`);
  // The real process is killed as soon as its database container exists: the runner is not made, the template is not finished.
  const options = { projectId: project, slotId: "s0", mirrorPath: t.mirror, env: { PORT: "3000" }, allowlist: [], image: t.image, labels: t.labels, database: true };
  const child = spawn(process.execPath, [new URL("../../test/run/create-slot-child.ts", import.meta.url).pathname, JSON.stringify(options)], { stdio: "ignore" });
  const exited = new Promise<void>((r) => child.once("exit", () => r()));
  for (let i = 0; i < 600 && !(await parts("s0")).some((p) => p.endsWith(".db")); i++) await new Promise((r) => setTimeout(r, 50));
  child.kill("SIGKILL");
  await exited;
  await new Promise((r) => setTimeout(r, 3000)); // docker commands that the dead process had started finish by themselves
  const left = await parts("s0");
  assert.ok(left.some((p) => p.endsWith(".db")), `control: the killed create left its database container: ${left.join(" ")}`);
  assert.ok(!left.some((p) => p.endsWith(".runner")), `control: the create was cut before the runner: ${left.join(" ")}`);
  const store = Store.open(join(dir, "db.sqlite"), { clock: () => new Date() });
  try {
    const res = await startupSlots({ store, projectId: project, lock: lockProjectSlots(store, project), labels: t.labels, live: new Set([`${project}/s1`]), report: () => undefined });
    assert.deepEqual([res.destroyed, res.quarantined], [["s0"], []]);
    assert.deepEqual(await parts("s0"), [], "container, volume and network of the killed create are gone");
    assert.deepEqual(await parts("s1"), live, "the live slot keeps every one of its resources, the database too");
    assert.deepEqual((await listSlots({ labels: t.labels })).map((s) => s.slotId), ["s1"]);
  } finally {
    store.close();
  }
});

test("a database service that does not start is infrastructure: no attempt is used, the slot is removed, and the task is not failed by it", { timeout: 15 * 60_000 }, async () => {
  const c = await openCase(t, verifyImage, {
    n: 20, services: "\n  services: [postgres]",
    open: { runApi: { workspace: { createSlot: async (o) => await createSlot({ ...o, dbImageForTests: MISSING_DB_IMAGE }) } } },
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
