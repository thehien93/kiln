import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { runGit, taskBranch } from "../git/index.ts";
import { ensureVerifyImage } from "../verify/index.ts";
import { docker } from "../workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "../../test/workspace/docker-helpers.ts";
import type { TestEnv } from "../../test/workspace/docker-helpers.ts";
import { VERIFIED_EVENT } from "./facts.ts";
import type { VerifiedPayload } from "./facts.ts";
import { runTask } from "./loop.ts";
import { openCase, psql, slotOf, TAINT } from "../../test/run/services-kit.ts";

// workspace.services: [postgres] through the real entry (#178, spec 2 and 7.4 I11): `openRuntime` + `runTask` with real containers. The
// project asks for postgres; the agent gets the database of its slot; the grading run gets a database of its own, copied from the clean
// template, so what the agent wrote into its database never reaches it; everything is gone when the task is over.
let t: TestEnv;
let verifyImage: string;
before(async () => {
  t = await setupTestEnv();
  verifyImage = await ensureVerifyImage({ tag: `kiln-verify-test:${t.id}`, labels: t.labels });
}, { timeout: 30 * 60_000 });
after(async () => {
  await docker(["image", "rm", verifyImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

describe("workspace.services: [postgres] in the loop", () => {
  test("the agent has the database of its slot, the grading run has a clean database of its own, and everything is gone at the end", { timeout: 20 * 60_000 }, async () => {
    const c = await openCase(t, verifyImage, { n: 1, services: "\n  services: [postgres]" });
    try {
      const slot = await slotOf(c.rt.deps.workspace);
      assert.ok(slot !== undefined);
      // What the agent could do with its own database: write into it. The host stands in as the superuser the agent's role is not.
      await psql(slot.db.name, "runner", `CREATE TABLE ${TAINT} (v int); INSERT INTO ${TAINT} VALUES (1)`);
      const ending = runTask(c.rt.deps);
      let seenRunDb: string | undefined;
      let tainted: string | undefined;
      let kept: string | undefined;
      for (let i = 0; i < 600 && seenRunDb === undefined; i++) {
        const dbs = (await psql(slot.db.name, "postgres", "select datname from pg_database where datname like 'run\\_%' and datname <> 'runner'").catch(() => "")).split("\n").filter(Boolean);
        if (dbs[0] !== undefined) {
          seenRunDb = dbs[0];
          tainted = await psql(slot.db.name, seenRunDb, `select count(*) from information_schema.tables where table_name = '${TAINT}'`);
          kept = await psql(slot.db.name, "runner", `select count(*) from ${TAINT}`);
        } else await new Promise((r) => setTimeout(r, 500));
      }
      const end = await ending;
      assert.ok(seenRunDb !== undefined, "the grading run had a database while it ran");
      assert.equal(tainted, "0", "what the agent wrote into its own database is not in the database of the grading run");
      assert.equal(kept, "1", "control: the agent's own database kept what it wrote, at the same time");
      const v = c.rt.deps.store.listEvents(c.id).filter((e) => e.type === VERIFIED_EVENT).map((e) => e.payload as VerifiedPayload);
      assert.equal(v.at(-1)?.passed, true, `the verify saw a run database, ${JSON.stringify(v.at(-1)?.grading)}`);
      assert.equal(end?.status, "done");
      assert.equal(c.evaluated(), 1);
      const seen = (await runGit(["show", `refs/heads/${taskBranch(c.id)}:src/seen.txt`], { gitDir: c.rt.deps.git.engineGit })).stdout.toString().trim();
      assert.equal(seen, "u_runner db /runner", "the agent saw its own database and no other");
      await c.rt.deps.workspace.destroy();
      assert.deepEqual(await leftovers(t.id), [], "the database container and its volume go with the slot");
    } finally {
      await c.finish();
    }
  });

  test("a project without services gets no database container and no DATABASE_URL", { timeout: 20 * 60_000 }, async () => {
    const c = await openCase(t, verifyImage, { n: 2, services: "" });
    try {
      const slot = await slotOf(c.rt.deps.workspace);
      assert.ok(slot !== undefined);
      assert.equal(slot.runnerDatabaseUrl, undefined);
      assert.equal(await docker(["ps", "-aq", "--filter", `name=^${slot.db.name}$`], { timeoutMs: 60_000 }), "", "no database container");
    } finally {
      await c.finish();
    }
  });
});
