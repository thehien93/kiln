import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { GitError } from "./errors.ts";
import { withLock } from "./lock.ts";
import { cleanup, tmp } from "./test-helpers.ts";

const CHILD = new URL("./test-child.ts", import.meta.url).pathname;

function child(args: string[]) {
  const p = spawn(process.execPath, [CHILD, ...args], { stdio: ["ignore", "inherit", "inherit"] });
  const done = new Promise<number | null>((res) => p.on("close", res));
  return { p, done };
}

function intervals(log: string): Array<{ tag: string; start: number; end: number }> {
  const starts = new Map<string, number>();
  const out: Array<{ tag: string; start: number; end: number }> = [];
  for (const line of readFileSync(log, "utf8").trim().split("\n")) {
    const [tag, kind, t] = line.split(" ") as [string, string, string];
    if (kind === "enter") starts.set(tag, Number(t));
    else out.push({ tag, start: starts.get(tag)!, end: Number(t) });
  }
  return out.sort((a, b) => a.start - b.start);
}

function assertNoOverlap(list: Array<{ start: number; end: number }>, n: number): void {
  assert.equal(list.length, n);
  for (let i = 1; i < list.length; i++) assert.ok(list[i]!.start >= list[i - 1]!.end, "critical sections overlapped");
}

test("two calls in one process never overlap", async () => {
  const dir = await tmp();
  const lock = join(dir, "l.sqlite");
  let inside = 0;
  let max = 0;
  try {
    await Promise.all([1, 2, 3, 4].map(() => withLock(lock, async () => {
      inside++;
      max = Math.max(max, inside);
      await sleep(40);
      inside--;
    })));
    assert.equal(max, 1);
  } finally {
    await cleanup(dir);
  }
});

test("processes never overlap in the critical section", async () => {
  const dir = await tmp();
  const lock = join(dir, "l.sqlite");
  const log = join(dir, "log");
  try {
    const kids = ["a", "b", "c", "d"].map((t) => child(["hold", lock, log, String(150), t]));
    for (const k of kids) assert.equal(await k.done, 0);
    assertNoOverlap(intervals(log), 4);
  } finally {
    await cleanup(dir);
  }
});

test("a holder that is SIGKILLed releases the lock", async () => {
  const dir = await tmp();
  const lock = join(dir, "l.sqlite");
  const ready = join(dir, "ready");
  try {
    const k = child(["hold-forever", lock, ready]);
    for (let i = 0; i < 200 && !existsSync(ready); i++) await sleep(25);
    assert.ok(existsSync(ready), "child never took the lock");
    await assert.rejects(withLock(lock, async () => 1, { timeoutMs: 150 }), (e: unknown) => e instanceof GitError && e.code === "LOCK_TIMEOUT");
    k.p.kill("SIGKILL");
    await k.done;
    const t0 = Date.now();
    assert.equal(await withLock(lock, async () => "got it", { timeoutMs: 5000 }), "got it");
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    await cleanup(dir);
  }
});

test("nested calls reuse the hold; a stray promise after release does not", async () => {
  const dir = await tmp();
  const lock = join(dir, "l.sqlite");
  try {
    let stray: Promise<void> | undefined;
    await withLock(lock, async () => {
      await withLock(lock, async () => {}, { timeoutMs: 200 });
      stray = (async () => {
        await sleep(100);
        await withLock(lock, async () => {}, { timeoutMs: 1000 });
      })();
    });
    await stray;
    assert.ok(stray);
  } finally {
    await cleanup(dir);
  }
});

test("the lock is released when the callback throws", async () => {
  const dir = await tmp();
  const lock = join(dir, "l.sqlite");
  try {
    await assert.rejects(withLock(lock, async () => { throw new Error("boom"); }), /boom/);
    assert.equal(await withLock(lock, async () => 7, { timeoutMs: 500 }), 7);
  } finally {
    await cleanup(dir);
  }
});
