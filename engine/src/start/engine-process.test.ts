import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { listEngineEvents } from "../store/index.ts";
import { queued } from "../scheduler/testkit.ts";
import { EngineStartError, bounded, makeKit, run } from "./testkit.ts";

const CHILD = fileURLToPath(new URL("./hold-lock-child.ts", import.meta.url));

// Lesson AN: recovery, journal healing and slot cleanup act only on what has no live owner; here the owner is another process.
test("AN: while another process owns the project, an engine is refused with that process named, and it recovers, heals and removes nothing", async () => {
  const k = makeKit();
  const child = spawn(process.execPath, [CHILD, join(k.dir, "kiln.sqlite"), "p"], { env: { PATH: process.env["PATH"] ?? "" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let errOut = "";
  child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
  child.stderr.on("data", (d: Buffer) => { errOut += d.toString(); });
  try {
    for (let i = 0; i < 1000 && !out.includes("held"); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(out.includes("held"), `the child holds the project: ${errOut}`);
    await assert.rejects(bounded(run(k.options()), "engine"), (e: unknown) => e instanceof EngineStartError && e.code === "LOCKED" && e.message.includes(`pid ${child.pid}`));
    assert.deepEqual(k.log.filter((l) => l === "recover" || l === "slots" || l === "tick"), [], "nothing ran against the other process's project");
  } finally {
    child.kill("SIGKILL");
    k.ctl.abort();
    k.store.close();
  }
});

// Lesson AN, the engine's own lock: when it is lost another engine may own the project, and its slots carry the same names.
test("AN: a lost project lock stops the running task, leaves the slots alone, says so, and exits 1", async () => {
  const k = makeKit("p", 3, 150);
  queued(k.store, { id: "p#1", project: "p", maxRuns: 5 });
  let aborted = false;
  let started!: () => void;
  const running = new Promise<void>((r) => { started = r; });
  const engine = run(k.options({ runTask: async (c) => {
    started();
    await new Promise<void>((r) => c.signal.addEventListener("abort", () => r(), { once: true }));
    aborted = true;
  } }));
  try {
    await bounded(running, "the task started");
    k.store.transaction((db) => { db.exec("UPDATE locks SET token = token + 1 WHERE task_id = 'slots:p'"); }); // another engine took the project
    assert.equal(await bounded(engine, "the engine ends by itself"), 1);
    assert.ok(aborted, "the running task was told to stop");
    assert.deepEqual(k.pool.holders(), ["p#1"], "the engine did not remove the slots: they may belong to the new owner");
    const kinds = listEngineEvents(k.store, "p", 20).events.map((e) => e.kind);
    assert.ok(kinds.includes("lock.lost") && kinds.includes("slots.left"), kinds.join(","));
  } finally {
    k.ctl.abort();
    k.store.close();
  }
});

// A call to GitHub that never answers must not hold the shutdown, and what it does when it finally ends is dropped, never a crash.
test("a first tick that hangs does not hold a stop: the engine ends within the bound and says the tick was left", async () => {
  const k = makeKit();
  let release!: () => void;
  const hang = new Promise<void>((_, rej) => { release = () => rej(new Error("late failure of a hung call")); });
  hang.catch(() => undefined);
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown): void => { unhandled.push(e); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const engine = run(k.options({ tick: async () => { k.log.push("tick"); await hang; }, runTask: async () => undefined }));
    for (let i = 0; i < 200 && !k.log.includes("tick"); i++) await new Promise((r) => setTimeout(r, 5));
    k.ctl.abort(); // SIGTERM while the first tick hangs
    assert.equal(await bounded(engine, "the engine ends although the tick hangs", 2000), 0);
    assert.ok(listEngineEvents(k.store, "p", 20).events.some((e) => e.kind === "shutdown.late"), "the left tick is reported");
    k.store.close();
    release(); // the hung call fails after the engine is gone and the store is closed
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(unhandled, [], "a late failure was dropped, not thrown");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a rate limit is told once per window: the passes that fail at once with it say nothing new, and the workers go on", async () => {
  const k = makeKit();
  queued(k.store, { id: "p#1", project: "p", maxRuns: 5 });
  let ticks = 0;
  const limit = Object.assign(new Error("GitHub rate limit"), { code: "RATE_LIMITED", retryAt: 5_000_000 });
  const ran: string[] = [];
  const engine = run(k.options({ tickMs: 3, tick: async () => { ticks++; throw limit; }, runTask: async (c) => { ran.push(c.task.id); } }));
  try {
    for (let i = 0; i < 400 && ticks < 6; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(ticks >= 6, "the passes went on");
    assert.equal(listEngineEvents(k.store, "p", 50).events.filter((e) => e.kind === "tick.failed").length, 1, "told once");
    assert.deepEqual(ran, ["p#1"], "the workers were not held by it");
  } finally {
    k.ctl.abort();
    await bounded(engine, "stop");
    k.store.close();
  }
});
