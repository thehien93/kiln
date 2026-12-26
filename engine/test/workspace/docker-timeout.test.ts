import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { InvalidSpecError, createContainer, startContainer, connectNetwork, killContainerProcesses, execInContainer, createSlot, destroySlot, listSlots, findSlot, ensureRunnerImage, DockerTimeoutError, SlotCreateError, classifyWorkspaceError } from "../../src/workspace/index.ts";
import { DOCKER_QUICK_MS, MAX_DOCKER_TIMEOUT_MS, docker, quickLimit, runDocker } from "../../src/workspace/docker-cli.ts";
import { startDb } from "../../src/workspace/db.ts";
import type { ContainerHandle } from "../../src/workspace/index.ts";

// A fake docker that never answers some calls (`sleep`, killed by the client's timeout) and answers the others. It logs every call, so
// a test asserts the exact calls and not only that nothing else ran (lesson C).
// The fake sleeps only a few seconds: a test that loses its timer ends with a failed assertion after that, never after minutes (L144).
async function fake(hang: readonly string[], answers: Record<string, string> = {}, sleepS = 2): Promise<{ bin: string; log: () => Promise<string[]>; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "kiln-fake-docker-"));
  const cases = [
    ...hang.map((h) => `  "${h}"*) exec sleep ${sleepS} ;;`),
    ...Object.entries(answers).map(([k, v]) => (v === "!" ? `  "${k}"*) exit 1 ;;` : `  "${k}"*) printf '%s' '${v}' ;;`)),
  ].join("\n");
  const script = `#!/bin/sh
echo "$*" >> "${dir}/log"
case "$*" in
${cases}
  *"inspect --format {{.Name}}"*) exit 1 ;;
  *) printf 'id1' ;;
esac
`;
  await writeFile(join(dir, "docker"), script);
  await chmod(join(dir, "docker"), 0o755);
  const log = async (): Promise<string[]> => (await readFile(join(dir, "log"), "utf8").catch(() => "")).split("\n").filter(Boolean);
  return { bin: join(dir, "docker"), log, dir };
}
const handle = (bin: string, quickMs: number): ContainerHandle => ({ name: "kiln.p.s.runner", bin, quickMs, secrets: [] });
const isTimeout = (e: unknown): boolean => e instanceof DockerTimeoutError && e.code === "DOCKER_TIMEOUT";
/** `seen` is `expected` with calls left out (a killed client may not have logged), in the same order, and nothing else. */
const inOrder = (seen: readonly (string | undefined)[], expected: readonly string[]): boolean => {
  let at = 0;
  for (const v of seen) {
    const k = expected.indexOf(v ?? "", at);
    if (k < 0) return false;
    at = k + 1;
  }
  return true;
};
const within = async (ms: number, f: () => Promise<unknown>): Promise<unknown> => {
  const t = Date.now();
  const r = await f().then(() => "ok", (e: unknown) => e);
  assert.ok(Date.now() - t < ms, `ended within ${ms} ms`);
  return r;
};

test("the shared limit is one constant, required on every call, and a timeout is an infra error with its own code", () => {
  assert.equal(DOCKER_QUICK_MS, 30_000);
  assert.equal(quickLimit(), 30_000);
  assert.equal(quickLimit({ quickMs: 500 }), 500, "the limit is injected through the options, never changed for everyone");
  assert.equal(classifyWorkspaceError("DOCKER_TIMEOUT"), "infra");
});

test("docker() and runDocker: a call that never answers is killed at the limit; docker() throws DOCKER_TIMEOUT, runDocker reports timedOut", async () => {
  const f = await fake(["hang"]);
  assert.ok(isTimeout(await within(3000, () => docker(["hang"], { bin: f.bin, timeoutMs: 300 }))));
  const r = await runDocker(["hang"], { bin: f.bin, timeoutMs: 300 });
  assert.equal(r.timedOut, true);
  assert.ok((await f.log()).every((l) => l === "hang"), "only the call that hangs");
});

test("each workspace function that creates, starts, inspects or lists ends in seconds on a docker that never answers, as an infra timeout, with the exact calls", async () => {
  const Q = 600;
  const cases: Array<[string, (bin: string) => Promise<unknown>, string[]]> = [
    ["createContainer", (bin) => createContainer({ name: "kiln.p.s.runner", image: "img", labels: {}, network: "n", bin, quickMs: Q }), ["create"]],
    ["startContainer", (bin) => startContainer(handle(bin, Q)), ["start kiln.p.s.runner"]],
    ["connectNetwork", (bin) => connectNetwork(handle(bin, Q), "net"), ["network connect net kiln.p.s.runner"]],
    ["killContainerProcesses", (bin) => killContainerProcesses(handle(bin, Q)), ["inspect --format {{.State.Running}} kiln.p.s.runner"]],
    ["ensureRunnerImage", (bin) => ensureRunnerImage({ bin, quickMs: Q, tag: "kiln-runner:timeout-test" }), ["image inspect --format {{.Id}} kiln-runner:timeout-test"]],
    ["destroySlot", (bin) => destroySlot("p", "s", { bin, quickMs: Q }), ["ps -aq --filter label=kiln.slot=p.s"]],
    ["listSlots", (bin) => listSlots({ bin, quickMs: Q }), ["ps -a --filter label=kiln.slot"]],
    ["findSlot", (bin) => findSlot("p", "s", { bin, quickMs: Q }), ["ps -a --filter label=kiln.slot"]],
    ["startDb", (bin) => startDb({ key: "p.s", db: { name: "kiln.p.s.db", bin, quickMs: Q, secrets: [] }, network: "n" } as never, {}, { containers: [], volumes: [] }, bin), ["volume create"]],
  ];
  for (const [name, call, prefix] of cases) {
    const f = await fake(["create", "start", "network", "inspect", "image", "ps", "volume", "kill"]);
    const e = await within(5000, () => call(f.bin));
    assert.ok(isTimeout(e), `${name}: ${String(e)}`);
    const log = await f.log();
    // The invariant that holds at any start speed (L129): never more than the one call, and that call is the expected one. The timeout itself proves it ran.
    assert.ok(log.length <= 1 && log.every((l) => l.startsWith(prefix[0]!)), `${name}: ${JSON.stringify(log)}`);
  }
});

test("execInContainer: a command past its limit is killed, and when the cleanup hangs too, the call still ends with an infra timeout", async () => {
  const f = await fake(["exec", "inspect"]);
  const e = await within(5000, () => execInContainer(handle(f.bin, 600), { args: ["sleep", "100"], timeoutMs: 300 }));
  assert.ok(isTimeout(e), String(e));
  const verbs = (await f.log()).map((l) => l.split(" ")[0]);
  assert.ok(inOrder(verbs, ["exec", "inspect"]), JSON.stringify(verbs));
});

// L10: a client that is killed before its shell wrote the log line leaves no line (the machine was busy at its start). The calls that are
// logged are still a part of [exec, inspect] in this order. The old check read the first line as `exec` and failed once in about ten loaded runs.
test("execInContainer: when the exec client is killed before it logged (slow start), the log holds only the cleanup call and that is still the expected order", async () => {
  const f = await fake(["inspect"]);
  const slow = join(f.dir, "docker-slow");
  await writeFile(slow, `#!/bin/sh\ncase "$1" in exec) exec sleep 5 ;; esac\nexec '${f.bin}' "$@"\n`);
  await chmod(slow, 0o755);
  const e = await within(5000, () => execInContainer(handle(slow, 600), { args: ["sleep", "100"], timeoutMs: 300 }));
  assert.ok(isTimeout(e), String(e));
  const verbs = (await f.log()).map((l) => l.split(" ")[0]);
  assert.deepEqual(verbs, ["inspect"], "the exec line is missing: it never ran far enough to log");
  assert.ok(inOrder(verbs, ["exec", "inspect"]), JSON.stringify(verbs));
  assert.ok(!inOrder(["inspect", "exec"], ["exec", "inspect"]) && !inOrder(["exec", "ps"], ["exec", "inspect"]) && !inOrder(["exec", "inspect", "inspect"], ["exec", "inspect"]), "other calls, a wrong order and a third call are refused");
});

test("createSlot: a create that never answers is an infra timeout and is not read as 'created' (the network), and one that times out after the network exists is cleaned by label", async () => {
  const mirror = await mkdtemp(join(tmpdir(), "kiln-mirror-"));
  await mkdir(join(mirror, "objects"));
  await mkdir(join(mirror, "refs"));
  await writeFile(join(mirror, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(mirror, "config"), "[core]\n\tbare = true\n");
  const opts = (bin: string) => ({ projectId: "p", slotId: "s", mirrorPath: mirror, image: "img", bin, quickMs: 1200, env: {}, allowlist: [] });
  const a = await fake(["network create"], { create: "!" }, 3);
  const ea = await within(5000, () => createSlot(opts(a.bin)));
  assert.ok(isTimeout(ea), String(ea));
  assert.ok((await a.log()).length <= 1 && (await a.log()).every((l) => l.startsWith("network create")), "only the create ran");
  // The volume create hangs after the network was made: the volume may exist, the cleanup finds it by label and removes it.
  const b = await fake(["volume create"], { "network create": "net-id", "network ls -q": "net-id", "volume ls -q": "kiln.p.s.work", "ps -aq": "", create: "!" }, 3);
  const eb = await within(5000, () => createSlot(opts(b.bin)));
  assert.ok(eb instanceof SlotCreateError, String(eb));
  const log = await b.log();
  assert.ok(log.some((l) => l.startsWith("volume create")), "the create ran");
  assert.ok(log.some((l) => l === "volume rm --force kiln.p.s.work"), `the volume that may have been made is removed by label: ${JSON.stringify(log)}`);
  assert.ok(log.some((l) => l === "network rm net-id"), "the network too");
});

test("createSlot: an 'exists?' check that never answers is an infra timeout, never 'does not exist': nothing is created after it", async () => {
  const mirror = await mkdtemp(join(tmpdir(), "kiln-mirror-"));
  await mkdir(join(mirror, "objects"));
  await mkdir(join(mirror, "refs"));
  await writeFile(join(mirror, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(mirror, "config"), "[core]\n\tbare = true\n");
  const f = await fake(["container inspect"], { "network create": "net-id", "network ls -q": "", "volume ls -q": "", "ps -aq": "", create: "!" }, 3);
  const e = await within(5000, () => createSlot({ projectId: "p", slotId: "s", mirrorPath: mirror, image: "img", bin: f.bin, quickMs: 1200, env: {}, allowlist: [] }));
  assert.ok(e instanceof SlotCreateError && /did not answer/.test(e.message), String(e));
  assert.ok(!(await f.log()).some((l) => l.startsWith("volume create")), "no create after the check that timed out");
});

test("runDocker refuses a limit that is not an integer from 1 to the maximum, at once and without starting docker; the bounds themselves are accepted", async () => {
  const f = await fake([]);
  for (const bad of [0, -1, NaN, Infinity, -Infinity, 1.5, MAX_DOCKER_TIMEOUT_MS + 1, 2 ** 31, Number.MAX_SAFE_INTEGER]) {
    const e = await within(1000, () => runDocker(["x"], { bin: f.bin, timeoutMs: bad }));
    assert.ok(e instanceof InvalidSpecError && /timeoutMs must be an integer/.test(e.message), `${bad}: ${String(e)}`);
    assert.ok(await docker(["x"], { bin: f.bin, timeoutMs: bad }).then(() => false, (x: unknown) => x instanceof InvalidSpecError), `docker() too: ${bad}`);
  }
  assert.deepEqual(await f.log(), [], "docker was never started");
  assert.equal(MAX_DOCKER_TIMEOUT_MS, 7_200_000);
  for (const ok of [1, 2, MAX_DOCKER_TIMEOUT_MS - 1, MAX_DOCKER_TIMEOUT_MS]) {
    const r = await within(3000, () => runDocker(["x"], { bin: "true", timeoutMs: ok }));
    assert.ok(!(r instanceof InvalidSpecError), `${ok} is accepted`);
  }
});
