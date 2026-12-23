import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openSlot } from "../workspace/index.ts";
import type { RunCtx } from "./docker-run.ts";
import { readEvidence } from "./evidence.ts";

// A docker whose `start -a` (the helper container) ends the way the test says; create, rm and the rest succeed.
async function ctxWith(startBody: string, oom = false, killEvent = false): Promise<{ ctx: RunCtx; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "kiln-evid-"));
  const bin = join(dir, "docker");
  await writeFile(bin, `#!/bin/sh\ncase "$1" in\n  create) echo cid-1;;\n  start) ${startBody};;\n  inspect) echo ${oom};;\n  events) echo ${killEvent ? "kill" : ""};;\nesac\nexit 0\n`);
  await chmod(bin, 0o755);
  return { dir, ctx: { id: "evid-test", slot: openSlot("p1", "s1", { bin }), bin, image: "img", made: { containers: [], volumes: [] } } };
}

test("a helper container that is killed from outside (a kill event) or crashes is an error to throw (infrastructure), not 'unusable evidence'", async () => {
  for (const code of [137, 143, 125, 126, 1]) {
    const { ctx, dir } = await ctxWith(`exit ${code}`, false, code === 137);
    try {
      await assert.rejects(readEvidence(ctx, "vol"), /evidence reader failed/, `exit ${code}`);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test("the reader's own exit codes for a bad file are 'unusable', and good bytes are parsed", async () => {
  for (const [code, re] of [[10, /missing/], [11, /not a regular file/], [12, /larger/], [13, /could not be read/]] as const) {
    const { ctx, dir } = await ctxWith(`exit ${code}`);
    try {
      const ev = await readEvidence(ctx, "vol");
      assert.equal(ev.state, "unusable");
      assert.match((ev as { reason: string }).reason, re);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  const { ctx, dir } = await ctxWith(`printf '%s' '{"passed":false,"tiers":[]}'`);
  try {
    assert.equal((await readEvidence(ctx, "vol")).state, "valid");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a reader that is killed for memory on the head's file is unusable evidence (a fail), not infrastructure; the same exit without OOM still throws", async () => {
  const { ctx, dir } = await ctxWith("exit 137", true);
  try {
    const ev = await readEvidence(ctx, "vol");
    assert.equal(ev.state, "unusable");
    assert.match((ev as { reason: string }).reason, /ran out of memory/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// Linux with cgroup v2: the kernel kills the process for memory and docker does not set OOMKilled (CI saw exit 137 with the flag false).
test("exit 137 that nobody sent through docker, with OOMKilled false, is a memory kill: tried again, a second run that works is used, three kills are unusable evidence", async () => {
  const counted = (n: number): string => `D="$(dirname "$0")"; k=$(cat "$D/n" 2>/dev/null || echo 0); echo $((k+1)) > "$D/n"; if [ $k -lt ${n} ]; then exit 137; fi; printf '%s' '{"passed":false,"tiers":[]}'`;
  const once = await ctxWith(counted(1));
  const always = await ctxWith(counted(99));
  try {
    assert.equal((await readEvidence(once.ctx, "vol")).state, "valid");
    assert.equal(await readFile(join(once.dir, "n"), "utf8"), "2\n");
    const ev = await readEvidence(always.ctx, "vol");
    assert.equal(ev.state, "unusable");
    assert.match((ev as { reason: string }).reason, /ran out of memory/);
    assert.equal(await readFile(join(always.dir, "n"), "utf8"), "3\n", "exactly KERNEL_KILL_ATTEMPTS tries");
  } finally { await rm(once.dir, { recursive: true, force: true }); await rm(always.dir, { recursive: true, force: true }); }
});
