import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { killContainerProcesses } from "../../src/workspace/index.ts";
import type { ContainerHandle } from "../../src/workspace/index.ts";
import { freezeEval } from "../../src/evaluate/container.ts";
import type { EvalBox } from "../../src/evaluate/container.ts";
import { EvaluateFailure } from "../../src/evaluate/errors.ts";

// A fake docker that keeps the state of one container in a file. Flags (files in the dir) shape the interleaving:
//   stopafterinspect  the first inspect answers "true", then another process stops the container (the race)
//   nokill            kill answers 0 and changes nothing (a container that cannot be stopped)
//   gonesecond        the container vanishes after the first inspect (kill fails, the second inspect fails)
//   noexist           every inspect fails "No such container"
//   garbage           inspect answers something that is neither true nor false
//   slowkill          kill takes 300 ms, so two callers overlap
//   hang              inspect never answers (a docker that does not answer)
async function fake(initial: "true" | "false", flags: readonly string[] = []) {
  const dir = await mkdtemp(join(tmpdir(), "kiln-killrace-"));
  const bin = join(dir, "docker");
  await writeFile(join(dir, "state"), initial);
  for (const f of flags) await writeFile(join(dir, f), "");
  await writeFile(bin, `#!/bin/sh
D='${dir}'
echo "$1" >> "$D/log"
case "$1" in
  inspect)
    [ -e "$D/hang" ] && exec sleep 30
    if [ -e "$D/gonesecond" ]; then
      if [ -e "$D/seen" ]; then echo "Error: No such container: x" >&2; exit 1; fi
      : > "$D/seen"; echo true; exit 0
    fi
    [ -e "$D/noexist" ] && { echo "Error: No such container: x" >&2; exit 1; }
    [ -e "$D/garbage" ] && { echo "maybe"; exit 0; }
    s=$(cat "$D/state"); echo "$s"
    [ -e "$D/stopafterinspect" ] && { rm "$D/stopafterinspect"; echo false > "$D/state"; }
    ;;
  kill)
    [ -e "$D/slowkill" ] && sleep 0.3
    { [ -e "$D/failkill" ] || [ "$(cat "$D/state")" = "false" ]; } && { echo "Error response from daemon: cannot kill container: x: Container x is not running" >&2; exit 1; }
    [ -e "$D/nokill" ] || echo false > "$D/state"
    ;;
  start) echo true > "$D/state" ;;
esac
exit 0
`);
  await chmod(bin, 0o755);
  const handle: ContainerHandle = { name: "kiln.p.s.eval", bin, secrets: [], ...(flags.includes("hang") ? { quickMs: 300 } : {}) };
  return {
    handle,
    state: async () => (await readFile(join(dir, "state"), "utf8")).trim(),
    log: async () => (await readFile(join(dir, "log"), "utf8").catch(() => "")).split("\n").filter(Boolean),
  };
}

test("a kill that fails because the container was stopped in between is a success when the second inspect says not running", async () => {
  const f = await fake("true", ["stopafterinspect"]);
  await killContainerProcesses(f.handle, { restart: false });
  assert.equal(await f.state(), "false");
  assert.deepEqual(await f.log(), ["inspect", "kill", "inspect"]);
});

test("the same race with restart ends in one running container", async () => {
  const f = await fake("true", ["stopafterinspect"]);
  await killContainerProcesses(f.handle);
  assert.equal(await f.state(), "true");
});

test("a failed kill stays an error when the second inspect does not say 'not running': still running, no such container, garbage", async () => {
  const still = await fake("true", ["failkill"]);
  await assert.rejects(killContainerProcesses(still.handle, { restart: false }), /not running/);
  assert.equal(await still.state(), "true", "the container still runs: the error is kept");

  const gone = await fake("true", ["noexist"]);
  await assert.rejects(killContainerProcesses(gone.handle, { restart: false }), /No such container/);

  const vanished = await fake("true", ["gonesecond", "failkill"]);
  await assert.rejects(killContainerProcesses(vanished.handle, { restart: false }), /not running/);

  const odd = await fake("true", ["garbage"]);
  await assert.rejects(killContainerProcesses(odd.handle, { restart: false }), /unexpected State.Running/);
});

test("two callers at once: one kill, the second sees the container stopped; both succeed (restart false)", async () => {
  const f = await fake("true", ["slowkill"]);
  await Promise.all([killContainerProcesses(f.handle, { restart: false }), killContainerProcesses(f.handle, { restart: false })]);
  assert.equal(await f.state(), "false");
  assert.equal((await f.log()).filter((l) => l === "kill").length, 1);
});

test("two callers at once with restart: no kill between the other's kill and start, one fresh process tree at the end", async () => {
  const f = await fake("true", ["slowkill"]);
  await Promise.all([killContainerProcesses(f.handle), killContainerProcesses(f.handle)]);
  assert.equal(await f.state(), "true");
  const verbs = (await f.log()).filter((l) => l !== "inspect");
  assert.deepEqual(verbs, ["kill", "start", "kill", "start"], "each call's kill is followed by its own start before the other call begins");
});

test("freezeEval: a kill and the freeze at the same time give no error; a container that still runs after the kill is checkout_unverifiable", async () => {
  const f = await fake("true", ["slowkill"]);
  const box = { container: f.handle } as unknown as EvalBox;
  await Promise.all([killContainerProcesses(f.handle, { restart: false }), freezeEval(box)]);
  assert.equal(await f.state(), "false");

  const stuck = await fake("true", ["nokill"]);
  const e = await freezeEval({ container: stuck.handle } as unknown as EvalBox).then(() => undefined, (x: unknown) => x);
  assert.ok(e instanceof EvaluateFailure && e.code === "checkout_unverifiable", String(e));
});

test("a docker that does not answer at the freeze is checkout_unverifiable, an infra failure that carries no verdict, within the limit of the call", async () => {
  const f = await fake("true", ["hang"]);
  const t0 = Date.now();
  const e = await freezeEval({ container: f.handle } as unknown as EvalBox).then(() => undefined, (x: unknown) => x);
  assert.ok(e instanceof EvaluateFailure && e.code === "checkout_unverifiable", String(e));
  assert.equal((e as EvaluateFailure).class, "infra", "an infra failure is retried; it is never a verdict");
  assert.match((e as EvaluateFailure).message, /could not be stopped/);
  assert.ok(Date.now() - t0 < 10_000, "the call ended at its own limit, not when the hanging docker did");
  assert.equal(await f.state(), "true", "nothing was changed by the failed call");
});
