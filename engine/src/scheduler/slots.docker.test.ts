import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Store } from "../store/index.ts";
import { createSlot, listSlots } from "../workspace/index.ts";
import { setupTestEnv, type TestEnv } from "../../test/workspace/docker-helpers.ts";
import { lockProjectSlots, startupSlots } from "./slots.ts";

let t: TestEnv;
let project: string;
const dir = mkdtempSync(join(tmpdir(), "kiln-startup-"));
before(async () => { t = await setupTestEnv(); project = `t${t.id}`; }, { timeout: 25 * 60_000 });
after(async () => { await t.cleanup(); rmSync(dir, { recursive: true, force: true }); });

const make = (slotId: string) => createSlot({ projectId: project, slotId, mirrorPath: t.mirror, env: { PORT: "3000" }, allowlist: ["registry.npmjs.org:443"], image: t.image, labels: t.labels });

test("start: a leftover slot is removed, the slot of a live task is not touched", async () => {
  t.slotIds.push("s0", "s1");
  await make("s0");
  await make("s1");
  const store = Store.open(join(dir, "db.sqlite"), { clock: () => new Date() });
  const lock = lockProjectSlots(store, project);
  const reported: string[] = [];
  const res = await startupSlots({ store, projectId: project, lock, labels: t.labels, live: new Set([`${project}/s1`]), report: (q) => { reported.push(q.slotId); } });
  assert.deepEqual([res.destroyed, res.quarantined, reported], [["s0"], [], []]);
  const left = (await listSlots({ labels: t.labels })).map((s) => s.slotId);
  assert.deepEqual(left, ["s1"], "s0 is gone with all its resources; s1 is untouched");
  store.close();
});
