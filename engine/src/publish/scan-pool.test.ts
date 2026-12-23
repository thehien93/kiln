import { describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { PublishError } from "./errors.ts";
import { MARKER, scanner } from "./fixtures/refs.ts";
import { DEFAULT_SCAN_LIMITS, ScanSession, type ScanLimits } from "./scan-pool.ts";

const limits = (over: Partial<ScanLimits> = {}): ScanLimits => ({ ...DEFAULT_SCAN_LIMITS, ...over });

async function rejection(p: Promise<unknown>): Promise<PublishError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof PublishError, String(e));
    return e;
  }
  assert.fail("expected a rejection");
}

/**
 * A rejection that must arrive within `ms` of real time. AbortSignal.timeout is not one of the timers that
 * mock.timers fakes, so it still fires in the push-timeout test. Without it, a broken session would leave the test
 * waiting forever with a live worker, and the whole test process would hang instead of failing.
 */
function promptly<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  const guard = AbortSignal.timeout(ms);
  return new Promise<T>((resolve, reject) => {
    guard.addEventListener("abort", () => reject(new Error(`${what}: no answer within ${ms} ms of real time`)), { once: true });
    p.then(resolve, reject);
  });
}

const FAIL_FAST_MS = 8_000;

describe("ScanSession", () => {
  test("a signal that is already aborted refuses to open", async () => {
    const ctl = new AbortController();
    ctl.abort();
    const e = await rejection(ScanSession.open(MARKER, limits(), ctl.signal));
    assert.equal(e.code, "ABORTED");
  });

  test("aborting the signal during a scan terminates the worker at once", { timeout: 60_000 }, async () => {
    const ctl = new AbortController();
    const session = await ScanSession.open(scanner("hangScan"), limits({ fileTimeoutMs: 600_000 }), ctl.signal);
    try {
      const pending = rejection(session.scan("x", "p"));
      ctl.abort();
      const e = await promptly(pending, FAIL_FAST_MS, "abort");
      assert.equal(e.code, "ABORTED", "ended by the abort: the per-file timeout (600 s) and the per-push one would give UNSCANNABLE");
    } finally {
      await session.close();
    }
  });

  // The push clock starts when the session is created, so it also counts the worker's start-up, which takes seconds
  // on a loaded machine. The test therefore fakes only setTimeout: the worker boots on real events, and the push
  // timer fires when the test says so, while the worker is stuck inside the call.
  test("the per-push timeout terminates a worker that is stuck inside a call", { timeout: 60_000 }, async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    let session: ScanSession | undefined;
    try {
      session = await ScanSession.open(scanner("hangScan"), limits({ fileTimeoutMs: 600_000, totalTimeoutMs: 300 }));
      const pending = rejection(session.scan("x", "p"));
      mock.timers.tick(300);
      const e = await promptly(pending, FAIL_FAST_MS, "push timeout");
      assert.equal(e.code, "UNSCANNABLE");
      assert.match(e.message, /for this push/);
    } finally {
      mock.timers.reset();
      await session?.close(); // a worker that was not stopped would keep the test process alive
    }
  });

  test("the per-file timeout names itself", async () => {
    const session = await ScanSession.open(scanner("hangScan"), limits({ fileTimeoutMs: 250 }));
    const e = await rejection(session.scan("x", "p"));
    await session.close();
    assert.match(e.message, /did not answer within 250 ms/);
  });

  test("the byte cap counts what was already handed over", async () => {
    const session = await ScanSession.open(scanner("cleanScan"), limits({ maxTotalBytes: 100 }));
    assert.deepEqual(await session.scan("x".repeat(60), "p"), []);
    const e = await rejection(session.scan("x".repeat(60), "p"));
    await session.close();
    assert.equal(e.code, "UNSCANNABLE");
    assert.match(e.message, /more than 100 bytes/);
  });

  test("the item cap counts calls", async () => {
    const session = await ScanSession.open(scanner("cleanScan"), limits({ maxItems: 2 }));
    await session.scan("a", "p");
    await session.scan("b", "p");
    const e = await rejection(session.scan("c", "p"));
    await session.close();
    assert.match(e.message, /more than 2 items/);
  });

  test("a reply the scanner posts to the parent itself, with another id, fails the scan", async () => {
    const session = await ScanSession.open(scanner("forgeScan"), limits());
    const e = await rejection(session.scan("x", "p"));
    await session.close();
    assert.equal(e.code, "SCANNER_FAILED");
    assert.match(e.message, /out of turn/);
  });
});
