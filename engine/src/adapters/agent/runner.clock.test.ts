import assert from "node:assert/strict";
import { test } from "node:test";
import { createClaudeRunner } from "./runner.ts";
import { makeInput } from "./test-kit.ts";
import type { Clock, ExecExit, ExecFn, ExecHandle, RunResult } from "./types.ts";

// Deterministic timing: a manual clock and a scripted process, so no test sleeps.

class FakeClock implements Clock {
  #now = 0;
  #next = 1;
  #timers = new Map<number, { at: number; fn: () => void }>();
  now(): number {
    return this.#now;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.#next++;
    this.#timers.set(id, { at: this.#now + ms, fn });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.#timers.delete(h as number);
  }
  async tick(ms: number): Promise<void> {
    const target = this.#now + ms;
    for (;;) {
      await flush();
      const due = [...this.#timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      this.#timers.delete(due[0]);
      this.#now = Math.max(this.#now, due[1].at);
      due[1].fn();
    }
    this.#now = target;
    await flush();
  }
}

const flush = () => new Promise<void>((r) => setImmediate(r));

class Script {
  kills: string[] = [];
  #queue: Uint8Array[] = [];
  #wake: (() => void) | undefined;
  #ended = false;
  #exit!: (e: ExecExit) => void;
  readonly exited = new Promise<ExecExit>((r) => (this.#exit = r));
  readonly dieOn: "SIGTERM" | "SIGKILL" | "never";
  constructor(dieOn: "SIGTERM" | "SIGKILL" | "never") {
    this.dieOn = dieOn;
  }

  line(o: unknown): void {
    this.#queue.push(Buffer.from(JSON.stringify(o) + "\n"));
    this.#wake?.();
  }
  end(): void {
    this.#ended = true;
    this.#wake?.();
  }
  exit(code: number): void {
    this.end();
    this.#exit({ code, signal: null });
  }
  readonly exec: ExecFn = async () => {
    const self = this;
    async function* stdout(): AsyncGenerator<Uint8Array> {
      for (;;) {
        const chunk = self.#queue.shift();
        if (chunk !== undefined) yield chunk;
        else if (self.#ended) return;
        else await new Promise<void>((r) => (self.#wake = r));
      }
    }
    async function* stderr(): AsyncGenerator<Uint8Array> {}
    const handle: ExecHandle = {
      stdout: stdout(),
      stderr: stderr(),
      exit: this.exited,
      kill: (signal) => {
        this.kills.push(signal);
        if (this.dieOn === signal) {
          this.end();
          this.#exit({ code: null, signal });
        }
      },
    };
    return handle;
  };
}

const asst = { type: "assistant", message: {} };
const retry = { type: "system", subtype: "api_retry", error_status: 503 };

function start(script: Script, clock: FakeClock, over = {}): Promise<RunResult> {
  const runner = createClaudeRunner({ exec: script.exec, clock, killGraceMs: 100, readFile: () => "{}" });
  return runner.run(makeInput("/work", {}, { stallTimeoutMs: 1000, timeoutMs: 60_000, ...over }));
}

test("stall fires exactly at stall_timeout and a progress event restarts the countdown", async () => {
  const clock = new FakeClock();
  const script = new Script("SIGTERM");
  const run = start(script, clock);
  await clock.tick(900);
  script.line(asst);
  await clock.tick(900);
  assert.deepEqual(script.kills, [], "progress at 900 ms moved the deadline to 1900 ms");
  await clock.tick(99);
  assert.deepEqual(script.kills, []);
  await clock.tick(1);
  assert.deepEqual(script.kills, ["SIGTERM"]);
  const r = await run;
  assert.equal(r.exitReason, "stalled");
  assert.equal(r.exitConfirmed, true);
});

test("retry events do not move the stall deadline", async () => {
  const clock = new FakeClock();
  const script = new Script("SIGTERM");
  const run = start(script, clock);
  for (let i = 0; i < 9; i++) {
    await clock.tick(100);
    script.line(retry);
  }
  await clock.tick(100);
  const r = await run;
  assert.equal(r.exitReason, "api_error");
  assert.equal(r.retryEvents, 9);
  assert.equal(clock.now(), 1000);
});

test("timeoutMs is an absolute limit even with steady progress", async () => {
  const clock = new FakeClock();
  const script = new Script("SIGTERM");
  const run = start(script, clock, { timeoutMs: 3500 });
  for (let i = 0; i < 4; i++) {
    await clock.tick(900);
    script.line(asst);
  }
  await clock.tick(0);
  const r = await run;
  assert.equal(r.exitReason, "timed_out");
  assert.equal(r.durationMs, 3500);
  assert.match(r.detail ?? "", /3500/);
});

test("SIGTERM, then SIGKILL after the grace period, then give up without hanging the engine", async () => {
  const clock = new FakeClock();
  const script = new Script("never");
  const run = start(script, clock);
  await clock.tick(1000);
  assert.deepEqual(script.kills, ["SIGTERM"]);
  await clock.tick(100);
  assert.deepEqual(script.kills, ["SIGTERM", "SIGKILL"]);
  await clock.tick(100);
  const r = await run;
  assert.equal(r.exitReason, "stalled");
  assert.equal(r.exitConfirmed, false);
  assert.ok(r.warnings.some((w) => /had not exited/.test(w)));
});

test("a final event ends the countdowns: no stall or timeout fires after it", async () => {
  const clock = new FakeClock();
  const script = new Script("SIGTERM");
  const run = start(script, clock);
  script.line({ type: "result", subtype: "success", is_error: false, result: "x" });
  await clock.tick(10);
  script.exit(0);
  await clock.tick(5000);
  const r = await run;
  assert.deepEqual(script.kills, []);
  assert.equal(r.exitReason, "output_invalid", "the final event carried no valid handoff");
});
