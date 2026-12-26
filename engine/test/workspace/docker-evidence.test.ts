import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanupCtx, makeContainer } from "../../src/verify/docker-run.ts";
import type { RunCtx } from "../../src/verify/docker-run.ts";
import { DockerTimeoutError, startContainer } from "../../src/workspace/index.ts";
import { describeCall, docker, observeDockerCalls, runDocker } from "../../src/workspace/docker-cli.ts";
import { summarise, watchDockerCalls } from "./docker-evidence.ts";

// #98: the evidence for the next red docker run, and the proof that a `docker start` that answers after our limit leaves nothing unowned.
async function script(body: string): Promise<{ bin: string; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "kiln-evidence-"));
  await writeFile(join(dir, "docker"), `#!/bin/sh\nD='${dir}'\n${body}\n`);
  await chmod(join(dir, "docker"), 0o755);
  return { bin: join(dir, "docker"), dir };
}

test("describeCall names the verb and the container or volume, never the value of a flag", () => {
  assert.equal(describeCall(["start", "kiln.p.s.runner"]), "start kiln.p.s.runner");
  assert.equal(describeCall(["network", "create", "--label", "k=SECRETVALUE", "kiln.net"]), "network create kiln.net");
  assert.equal(describeCall(["create", "--name", "c1", "--env-file", "/dev/fd/3", "--label", "a=SECRETVALUE", "img"]), "create img");
  assert.equal(describeCall(["rm", "-f", "--volumes", "abc"]), "rm abc");
  assert.equal(describeCall(["volume", "rm", "--force", "v1"]), "volume rm v1");
  assert.ok(describeCall(["start", "x".repeat(500)]).length < 100);
});

test("a call over the limit is named with its command and time; a quick one is not; the summary has one line per verb; without an observer nothing is measured", async () => {
  const f = await script('case "$1" in slow) sleep 0.7;; esac\nprintf ok');
  const lines: string[] = [];
  const w = watchDockerCalls((l) => lines.push(l), 300);
  try {
    await docker(["start", "quick"], { bin: f.bin, timeoutMs: 5000 });
    await docker(["slow", "kiln.slow"], { bin: f.bin, timeoutMs: 5000 });
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0]!, /^\[docker-slow\] slow kiln\.slow took 0\.[789]s$/);
    const sum = summarise(w.calls.filter((c) => c.call.includes("quick") || c.call.includes("slow")));
    assert.equal(sum.length, 2);
    assert.match(sum.find((l) => l.includes("slow:"))!, /n=1 median=0\.[789]s p95=0\.[789]s max=0\.[789]s/);
  } finally {
    w.stop();
  }
  const before = w.calls.length;
  await runDocker(["start", "after"], { bin: f.bin, timeoutMs: 5000 });
  assert.equal(w.calls.length, before, "switched off: nothing is recorded");
  observeDockerCalls(() => { throw new Error("an observer must not change a call"); });
  try { assert.equal((await runDocker(["start", "x"], { bin: f.bin, timeoutMs: 5000 })).exitCode, 0); } finally { observeDockerCalls(undefined); }
});

test("a killed client is named in the timeout, with the container", async () => {
  const f = await script('case "$1" in start) exec sleep 5;; esac');
  const lines: string[] = [];
  const w = watchDockerCalls((l) => lines.push(l), 100);
  try {
    const e = await docker(["start", "kiln.p.s.runner"], { bin: f.bin, timeoutMs: 300 }).then(() => undefined, (x: unknown) => x);
    assert.ok(e instanceof DockerTimeoutError);
    assert.match(e.message, /^docker start did not answer within 300 ms \(start kiln\.p\.s\.runner; the client was stopped, the daemon may still finish it\)$/);
    assert.match(lines.join("\n"), /\[docker-slow\] start kiln\.p\.s\.runner took 0\.\ds \(the client was killed at its limit\)/);
  } finally { w.stop(); }
});

// A daemon that finishes a `start` after the client gave up: the container exists and runs although the engine saw an error. It must be
// owned (recorded when it was created) so that the cleanup of the run removes it, whether the start completes before or after the cleanup.
for (const order of ["cleanup first, the daemon finishes later", "the daemon finishes first, cleanup later"] as const) {
  test(`a docker start that answers after our limit leaves no container nobody owns (${order})`, async () => {
    const f = await script(`
case "$1" in
  create) : > "$D/created"; printf 'cid1' ;;
  start) ( sleep 1; [ -e "$D/removed" ] || : > "$D/running" ) >/dev/null 2>&1 & exec sleep 30 ;;
  rm) : > "$D/removed"; rm -f "$D/running"; : ;;
esac`);
    const ctx: RunCtx = { id: "v1", slot: { key: "k", labels: {} } as unknown as RunCtx["slot"], bin: f.bin, image: "img", made: { containers: [], volumes: [] } };
    const box = await makeContainer(ctx, "extract", { network: "none" });
    assert.deepEqual(ctx.made.containers, ["cid1"], "owned from the moment it was created");
    const e = await startContainer({ ...box, quickMs: 300 }).then(() => undefined, (x: unknown) => x);
    assert.ok(e instanceof DockerTimeoutError, String(e));
    if (order.startsWith("the daemon")) await new Promise((r) => setTimeout(r, 1500));
    assert.equal(existsSync(join(f.dir, "running")), order.startsWith("the daemon"), "the late start did (or did not yet) complete");
    assert.equal(await cleanupCtx(ctx), true);
    await new Promise((r) => setTimeout(r, 1500));
    assert.ok(existsSync(join(f.dir, "removed")), "the container was removed by id");
    assert.ok(!existsSync(join(f.dir, "running")), "nothing runs after the cleanup");
  });
}
