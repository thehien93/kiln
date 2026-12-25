import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { clearQuarantinedSlot, lockProjectSlots, unlockProjectSlots } from "../scheduler/index.ts";
import { Store, listQuarantine, saveQuarantine } from "../store/index.ts";
import { SlotDestroyError } from "../workspace/index.ts";
import { runCli } from "./commands.ts";

const NOW = new Date("2026-12-25T10:00:00Z");
function setup() {
  const home = mkdtempSync(join(tmpdir(), "kiln-slots-"));
  const store = Store.open(join(home, "kiln.sqlite"), { clock: () => NOW });
  for (const [p, s, i] of [["app", "s1", 1], ["app", "s2", 2], ["other", "s1", 1]] as const) {
    saveQuarantine(store, { projectId: p, slotId: s, slotIndex: i, taskId: `${p}#7`, leftover: ["container abc"], error: "docker rm failed", at: "2026-12-25T08:00:00Z" });
  }
  const calls: string[] = [];
  const run = async (destroy: ((p: string, s: string) => Promise<void>) | undefined, ...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["slots", "--home", home, ...args], { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) }, { env: {}, cwd: home, clock: () => NOW, ...(destroy === undefined ? {} : { clearSlot: (o: Parameters<typeof clearQuarantinedSlot>[0]) => clearQuarantinedSlot({ ...o, destroy }) }) });
    return { code, out: out.join(""), err: err.join("") };
  };
  return { home, store, calls, run };
}

test("kiln slots lists the quarantine with the reason, the time and the leftovers, and says how to clear", async () => {
  const k = setup();
  const r = await k.run(undefined);
  assert.equal(r.code, 0);
  assert.match(r.out, /3 slot\(s\) in quarantine/);
  assert.match(r.out, /app s1 {2}\s*2 h {2}task app#7 {2}docker rm failed {2}left: container abc/);
  assert.match(r.out, /kiln slots clear <slot> --project <id>/);
  const narrowed = await k.run(undefined, "--project", "other");
  assert.match(narrowed.out, /1 slot\(s\)/);
  assert.ok(!narrowed.out.includes("app s1"));
});

test("clear removes the slot by its exact project and name, and only then takes it off the list", async () => {
  const k = setup();
  const r = await k.run(async (p, s) => { k.calls.push(`${p}/${s}`); }, "clear", "s1", "--project", "app");
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(k.calls, ["app/s1"], "one removal, of that slot");
  assert.deepEqual(listQuarantine(k.store).map((q) => `${q.projectId}/${q.slotId}`), ["app/s2", "other/s1"]);
  assert.doesNotThrow(() => unlockProjectSlots(k.store, lockProjectSlots(k.store, "app")), "the project lock is released");
});

test("clear keeps the slot when something is left, and when docker did not answer clearly", async () => {
  for (const failure of [new SlotDestroyError(["container abc", "volume v1"]), new Error("docker: cannot connect to the daemon")]) {
    const k = setup();
    const r = await k.run(async () => { throw failure; }, "clear", "s1", "--project", "app");
    assert.equal(r.code, 1);
    assert.match(r.err, /slot s1 stays in quarantine/);
    assert.equal(listQuarantine(k.store, "app").length, 2, "nothing left the list");
  }
});

test("clear refuses a name that is not a slot name with exit 2, and a slot that is not listed with exit 1; docker is not called", async () => {
  const k = setup();
  for (const bad of ["app", "s", "s1x", "S1", "../s1", "s1 ", ""]) {
    const r = await k.run(async () => { k.calls.push(bad); }, "clear", bad, "--project", "app");
    assert.equal(r.code, 2, `${JSON.stringify(bad)}: ${r.out}${r.err}`);
    assert.match(r.err, /is not a slot name/);
  }
  assert.equal((await k.run(async () => { k.calls.push("x"); }, "clear", "s1", "s2", "--project", "app")).code, 2);
  assert.equal((await k.run(async () => { k.calls.push("x"); }, "clear", "s9", "--project", "app")).code, 1);
  assert.equal((await k.run(async () => { k.calls.push("x"); }, "clear", "s1")).code, 2, "the project is required");
  assert.deepEqual(k.calls, []);
  assert.equal(listQuarantine(k.store).length, 3);
});

test("clear refuses while an engine holds the project lock", async () => {
  const k = setup();
  const held = lockProjectSlots(k.store, "app");
  const r = await k.run(async () => { k.calls.push("x"); }, "clear", "s1", "--project", "app");
  assert.equal(r.code, 1);
  assert.match(r.err, /an engine runs project app/);
  assert.deepEqual(k.calls, []);
  unlockProjectSlots(k.store, held);
});
