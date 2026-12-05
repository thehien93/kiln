import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setupVerifyEnv } from "./docker-kit.ts";
import type { VerifyEnv } from "./docker-kit.ts";

let e: VerifyEnv;
before(async () => { e = await setupVerifyEnv(); }, { timeout: 25 * 60_000 });
after(async () => { await e.cleanup(); });

test("smoke: the kit fixture passes", async () => {
  const r = await e.run();
  console.log(JSON.stringify(r, null, 1));
  assert.equal(r.outcome, "passed");
});
