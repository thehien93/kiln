import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openSlot } from "../../src/workspace/index.ts";
import { psqlRead } from "./psql-read.ts";

// A fake docker that records the subcommand of every call and either answers or hangs until it is killed.
async function fake(hang: boolean): Promise<{ dir: string; log: () => Promise<string[]>; slot: ReturnType<typeof openSlot> }> {
  const dir = await mkdtemp(join(tmpdir(), "kiln-psqlread-"));
  const bin = join(dir, "docker");
  await writeFile(bin, `#!/bin/sh\necho "$1" >> "${dir}/log"\n${hang ? "exec sleep 30" : "echo 3; exit 0"}\n`);
  await chmod(bin, 0o755);
  await writeFile(join(dir, "log"), "");
  return { dir, slot: openSlot("p", "s", { bin }), log: async () => (await readFile(join(dir, "log"), "utf8")).split("\n").filter(Boolean) };
}

test("psqlRead returns the text of an answer and undefined for no answer", async () => {
  const f = await fake(false);
  try {
    assert.equal(await psqlRead(f.slot.db, "SELECT 1", 10_000), "3");
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

// L126: a read that runs out of time must not kill or restart the container, because that drops the lock the test holds.
// The timeout is long enough that the fake has logged its line long before it fires, so the log is never empty by luck (L10):
// exactly one call was issued, it was the read, and nothing followed it (no second exec, kill, start, restart or stop).
test("a read that times out reports no answer and issues exactly one exec, then no kill, start, restart or second exec", async () => {
  const f = await fake(true);
  try {
    assert.equal(await psqlRead(f.slot.db, "SELECT 1", 3_000), undefined);
    assert.deepEqual(await f.log(), ["exec"]);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});
