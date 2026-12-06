import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { claimId, runMain } from "./docker-run.ts";
import type { RunCtx } from "./docker-run.ts";
import { VerifyInputError } from "./errors.ts";
import type { ContainerHandle, Slot } from "../workspace/index.ts";

// A fake `docker` driven by files in its own directory, so runMain and claimId are tested without Docker.
let dir: string;
let bin: string;
const FAKE = `#!/bin/sh
D="$(dirname "$0")"
case "$1" in
  start|logs) exit 0 ;;
  wait) cat "$D/wait-out"; exit 0 ;;
  inspect) echo false; exit 0 ;;
  events) echo "$@" >> "$D/events-called"; if [ -e "$D/events-hang" ]; then exec sleep 30; fi; cat "$D/events-out"; exit 0 ;;
  create)
    name=""; prev=""
    for a in "$@"; do [ "$prev" = "--name" ] && name="$a"; prev="$a"; done
    if mkdir "$D/claimed-$name" 2>/dev/null; then echo "id-$name"; exit 0; fi
    echo "Conflict. The container name \\"/$name\\" is already in use" >&2; exit 125 ;;
  volume) exit 0 ;;
  *) exit 1 ;;
esac
`;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "kiln-fakedocker-"));
  bin = join(dir, "docker");
  await writeFile(bin, FAKE);
  await chmod(bin, 0o755);
});
after(async () => { await rm(dir, { recursive: true, force: true }); });

const ctx = (over: Partial<RunCtx> = {}): RunCtx => ({
  id: "idtest", slot: { key: "k", labels: {}, network: "none" } as unknown as Slot, bin, image: "img", made: { containers: [], volumes: [] }, ...over,
});
const handle = (): ContainerHandle => ({ name: "c1", bin, secrets: [] });
async function setup(wait: string, events: string, hang = false): Promise<void> {
  await rm(join(dir, "events-called"), { force: true });
  await rm(join(dir, "events-hang"), { force: true });
  await writeFile(join(dir, "wait-out"), `${wait}\n`);
  await writeFile(join(dir, "events-out"), events);
  if (hang) await writeFile(join(dir, "events-hang"), "");
}
const eventsCalled = async (): Promise<boolean> => (await readFile(join(dir, "events-called"), "utf8").catch(() => "")) !== "";

test("an outside kill event on any non-zero exit is infrastructure (HUP gives 129)", async () => {
  for (const code of ["129", "1", "137", "143"]) {
    await setup(code, "kill\n");
    await assert.rejects(runMain(ctx(), handle(), 5000), /killed from outside/, code);
  }
});

test("a non-zero exit without a kill event is the head's: returned, and exit 0 asks no question", async () => {
  await setup("129", "");
  assert.equal((await runMain(ctx(), handle(), 5000)).exitCode, 129);
  await setup("0", "kill\n");
  assert.equal((await runMain(ctx(), handle(), 5000)).exitCode, 0);
  assert.equal(await eventsCalled(), false);
});

test("a docker events query that times out is infrastructure, not 'not killed from outside'", async () => {
  await setup("137", "", true);
  await assert.rejects(runMain(ctx({ eventsTimeoutMs: 300 }), handle(), 5000), /timed out/);
});

test("two runs claiming the same verifyId: exactly one gets it, the other is refused as input", async () => {
  const id = `race-${Date.now()}`;
  const results = await Promise.allSettled([claimId(ctx({ id })), claimId(ctx({ id }))]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
  assert.ok(lost.reason instanceof VerifyInputError, String(lost.reason));
  assert.match(lost.reason.message, /already has resources/);
});
