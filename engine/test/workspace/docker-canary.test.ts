import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { canaryEnabled, machineState, startDockerCanary } from "./docker-canary.ts";

// #98: the canary tells, for the next red docker run, whether the daemon, its lock or `docker start` stood still, and what the machine waited for.
async function fake(slowVerb: string | undefined, slowS: number): Promise<{ bin: string; dir: string; proc: string; log: () => Promise<string[]> }> {
  const dir = await mkdtemp(join(tmpdir(), "kiln-canary-"));
  const proc = join(dir, "proc");
  await mkdir(join(proc, "pressure"), { recursive: true });
  await writeFile(join(proc, "loadavg"), "3.50 2.10 1.00 4/200 999\n");
  await writeFile(join(proc, "pressure", "io"), "some avg10=41.00 avg60=20.00 avg300=5.00 total=123\nfull avg10=30.00 avg60=10.00 avg300=2.00 total=45\n");
  await writeFile(join(proc, "pressure", "memory"), "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n");
  await writeFile(join(dir, "docker"), `#!/bin/sh
echo "$*" >> "${dir}/log"
case "$1" in
  image) printf 'img:1\\nother:2\\n' ;;
  create) printf 'cid1' ;;
  events) echo "container start c1"; echo "network create n1"; exec sleep 30 ;;
  rm) ;;
  ${slowVerb ?? "none"}) sleep ${slowS} ;;
esac
`);
  await chmod(join(dir, "docker"), 0o755);
  const log = async (): Promise<string[]> => (await readFile(join(dir, "log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { bin: join(dir, "docker"), dir, proc, log };
}
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test("canaryEnabled: only on GitHub Actions or when asked; machineState reads the load and the pressure files, and says when a file is not there", async () => {
  assert.equal(canaryEnabled({}), false);
  assert.equal(canaryEnabled({ GITHUB_ACTIONS: "true" }), true);
  assert.equal(canaryEnabled({ KILN_DOCKER_CANARY: "1" }), true);
  assert.equal(canaryEnabled({ GITHUB_ACTIONS: "false" }), false);
  const f = await fake(undefined, 0);
  const s = machineState(f.proc);
  assert.match(s[0]!, /^loadavg: 3\.50 /);
  assert.match(s[1]!, /^pressure io: some avg10=41\.00 .* \| full avg10=30\.00/);
  assert.equal(s[3], "pressure cpu: not available");
});

test("a probe over the limit is written with its time, the last events and the machine state; the quick ones are not; stop removes its container", async () => {
  const f = await fake("version", 0.6);
  const lines: string[] = [];
  const stop = startDockerCanary({ bin: f.bin, tickMs: 50, slowMs: 300, write: (l) => lines.push(l), procDir: f.proc });
  await wait(2500);
  stop();
  const text = lines.join("\n");
  assert.match(text, /\[docker-canary\] docker version took 0\.6s at \d\d:\d\d:\d\d\.\d{3}/);
  assert.match(text, /loadavg: 3\.50 2\.10/);
  assert.match(text, /pressure io: some avg10=41\.00/);
  assert.match(text, /event \d\d:\d\d:\d\d\.\d{3} container start c1/);
  assert.match(text, /event \d\d:\d\d:\d\d\.\d{3} network create n1/);
  assert.ok(!/docker start took|docker ps took/.test(text), "the quick probes are silent");
  const log = await f.log();
  assert.ok(log.includes("create --label " + log.find((l) => l.startsWith("create"))!.split("--label ")[1]!), "the container is created once");
  assert.ok(log.some((l) => l === "start cid1") && log.some((l) => l.startsWith("ps -q --filter label=kiln.test=canary-")), "the three probes ran");
  assert.ok(log.includes("rm -f cid1"), "stop removes the container by id");
});

test("nothing is written while every probe is quick", async () => {
  const f = await fake(undefined, 0);
  const lines: string[] = [];
  const stop = startDockerCanary({ bin: f.bin, tickMs: 50, slowMs: 300, write: (l) => lines.push(l), procDir: f.proc });
  await wait(1200);
  stop();
  assert.deepEqual(lines, []);
});

test("a slow docker start is named as such", async () => {
  const f = await fake("start", 0.6);
  const lines: string[] = [];
  const stop = startDockerCanary({ bin: f.bin, tickMs: 50, slowMs: 300, write: (l) => lines.push(l), procDir: f.proc });
  await wait(2000);
  stop();
  assert.match(lines.join("\n"), /docker start took 0\.6s/);
});

test("a jump of the canary's own clock between two ticks is written (the process or the machine stood still)", async () => {
  const f = await fake(undefined, 0);
  const lines: string[] = [];
  let shift = 0;
  let pauses = 0;
  // The clock jumps by 6 s inside the second wait, between two ticks and never in the middle of a probe.
  const pause = async (ms: number): Promise<void> => { if (++pauses === 2) shift = 6000; await wait(ms); };
  const stop = startDockerCanary({ bin: f.bin, tickMs: 50, slowMs: 3000, write: (l) => lines.push(l), procDir: f.proc, now: () => Date.now() + shift, pause });
  await wait(1500);
  stop();
  const text = lines.join("\n");
  assert.match(text, /the canary's own clock jumped 6\.\ds between two ticks/);
  assert.ok(!/docker (version|ps|start) took/.test(text), "no probe was slow");
});
