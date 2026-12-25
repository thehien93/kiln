import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { recoverEngine } from "./recovery.ts";
import { makeEnv } from "./test-kit.ts";
import type { Env } from "./test-kit.ts";

const open: Env[] = [];
afterEach(() => { for (const e of open.splice(0)) e.close(); });

test("recoverEngine removes the file-list folders of a dead engine and reports what it could not remove", async () => {
  const e = await makeEnv({ steps: 3 });
  open.push(e);
  const root = mkdtempSync(join(tmpdir(), "kiln-recover-sweep-"));
  const uid = process.getuid?.() ?? 0;
  const gone = join(root, `kiln-filelist-${uid}-2000000001-abc123`);
  const stuck = join(root, `kiln-filelist-${uid}-2000000001-zzz999`);
  mkdirSync(gone);
  mkdirSync(stuck);
  const r = await recoverEngine(e.deps, { root, alive: () => false, remove: async (d) => { if (d === stuck) throw new Error("EBUSY"); const { rm } = await import("node:fs/promises"); await rm(d, { recursive: true, force: true }); } });
  assert.equal(existsSync(gone), false);
  assert.deepEqual(r.removed, [gone]);
  assert.deepEqual(r.failed.map((f) => f.dir), [stuck]);
  assert.equal(e.calls.startup, 1, "the crashed runs are still recovered");
});
