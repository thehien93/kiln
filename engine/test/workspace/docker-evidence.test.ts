import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, glob, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanupCtx, makeContainer } from "../../src/verify/docker-run.ts";
import type { RunCtx } from "../../src/verify/docker-run.ts";
import { DockerTimeoutError, startContainer } from "../../src/workspace/index.ts";
import { describeCall, docker, isObservingDockerCalls, observeDockerCalls, runDocker } from "../../src/workspace/docker-cli.ts";
import { summarise, watchDockerCalls } from "./docker-evidence.ts";

// #98: the evidence for the next red docker run, and the proof that a `docker start` that answers after our limit leaves nothing unowned.
async function script(body: string): Promise<{ bin: string; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "kiln-evidence-"));
  await writeFile(join(dir, "docker"), `#!/bin/sh\nD='${dir}'\n${body}\n`);
  await chmod(join(dir, "docker"), 0o755);
  return { bin: join(dir, "docker"), dir };
}

test("describeCall names the verb and the kiln object", () => {
  assert.equal(describeCall(["start", "kiln.p.s.runner"]), "start kiln.p.s.runner");
  assert.equal(describeCall(["network", "create", "--label", "k=v", "kiln.net"]), "network create kiln.net");
  assert.equal(describeCall(["rm", "-f", "--volumes", "0123456789abcdef"]), "rm 0123456789abcdef");
  assert.equal(describeCall(["rm", "-f", "kiln.p.s.runner"]), "rm kiln.p.s.runner");
  assert.equal(describeCall(["volume", "rm", "--force", "kiln.v1"]), "volume rm kiln.v1");
  assert.equal(describeCall(["inspect", "--format", "{{.State.Running}}", "kiln.p.s.runner"]), "inspect kiln.p.s.runner");
  assert.equal(describeCall(["secret-verb", "kiln.x"]), "(other)");
  assert.ok(describeCall(["start", "kiln." + "x".repeat(500)]).length < 20, "a name past the limit is not printed");
});

// The value of a flag never shows, known flag or not: only the subcommand and a kiln name or a container id are on the list (an unknown
// flag such as --ulimit or -v is not on it either). Each shape is checked with a value that appears nowhere else.
test("describeCall never prints the value of a flag: -e, -eK=V, --env, --env=K=V, --env-file, -v, --ulimit and an unknown flag", () => {
  const V = "TOPSECRETVALUE";
  const shapes: string[][] = [
    ["create", "-e", `K=${V}`, "--name", "kiln.p.s.c", "img"],
    ["create", `-eK=${V}`, "img"],
    ["create", "--env", `K=${V}`, "img"],
    ["create", `--env=K=${V}`, "img"],
    ["create", "--env", V, "img"],
    ["create", "-e", `kiln.${V}`, "img"],
    ["create", "--env-file", `/run/${V}`, "img"],
    ["create", "-v", `kiln.vol-${V}:/data`, "img"],
    ["create", "-v", `kiln-${V}`, "img"],
    ["create", "--ulimit", `nofile=${V}`, "img"],
    ["create", "--ulimit", `kiln-${V}`, "img"],
    ["create", "--unknown-flag", `kiln.${V}`, "img"],
    ["create", "--unknown-flag", V, "img"],
    ["exec", "kiln.p.s.runner", "sh", "-c", `echo ${V}`],
    ["exec", "-e", `K=${V}`, "kiln.p.s.runner", "sh"],
    ["run", "-d", "--label", `kiln.test=${V}`, V],
  ];
  for (const args of shapes) assert.ok(!describeCall(args).includes(V), `${JSON.stringify(args)} printed ${describeCall(args)}`);
  assert.equal(describeCall(["exec", "kiln.p.s.runner", "sh", "-c", `echo ${V}`]), "exec kiln.p.s.runner");
});

test("the hook is off without the test setup: a fresh process never observes, nothing in the engine sources switches it on, and the test setup does", async () => {
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `import { isObservingDockerCalls } from ${JSON.stringify(new URL("../../src/workspace/docker-cli.ts", import.meta.url).href)}; process.stdout.write(String(isObservingDockerCalls()));`]);
  assert.equal(stdout, "false");
  const users: string[] = [];
  for await (const f of glob("engine/src/**/*.ts", { cwd: fileURLToPath(new URL("../../../", import.meta.url)) })) {
    const text = await readFile(fileURLToPath(new URL(`../../../${f}`, import.meta.url)), "utf8");
    if (/observeDockerCalls\(|docker-evidence|docker-canary/.test(text) && f !== "engine/src/workspace/docker-cli.ts") users.push(f);
  }
  assert.deepEqual(users, [], "production sources never switch the hook on");
  const w = watchDockerCalls(() => {});
  try { assert.equal(isObservingDockerCalls(), true); } finally { w.stop(); }
  assert.equal(isObservingDockerCalls(), false);
});

test("a call over the limit is named with its command and time; a quick one is not; the summary has one line per verb; without an observer nothing is measured", async () => {
  const f = await script('case "$1" in logs) sleep 0.7;; esac\nprintf ok');
  const lines: string[] = [];
  const w = watchDockerCalls((l) => lines.push(l), 300);
  try {
    await docker(["start", "kiln.quick"], { bin: f.bin, timeoutMs: 5000 });
    await docker(["logs", "kiln.slow"], { bin: f.bin, timeoutMs: 5000 });
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0]!, /^\[docker-slow\] logs kiln\.slow took 0\.[789]s$/);
    const sum = summarise(w.calls.filter((c) => c.call.includes("kiln.quick") || c.call.includes("kiln.slow")));
    assert.equal(sum.length, 2);
    assert.match(sum.find((l) => l.includes("logs:"))!, /n=1 median=0\.[789]s p95=0\.[789]s max=0\.[789]s/);
  } finally {
    w.stop();
  }
  const before = w.calls.length;
  await runDocker(["start", "kiln.after"], { bin: f.bin, timeoutMs: 5000 });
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
