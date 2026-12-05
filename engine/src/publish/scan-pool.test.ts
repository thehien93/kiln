import { describe, test } from "node:test";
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

describe("ScanSession", () => {
  test("a signal that is already aborted refuses to open", async () => {
    const ctl = new AbortController();
    ctl.abort();
    const e = await rejection(ScanSession.open(MARKER, limits(), ctl.signal));
    assert.equal(e.code, "ABORTED");
  });

  test("aborting the signal during a scan terminates the worker at once", async () => {
    const ctl = new AbortController();
    const session = await ScanSession.open(scanner("hangScan"), limits({ fileTimeoutMs: 6_000 }), ctl.signal);
    setTimeout(() => ctl.abort(), 200);
    const t0 = Date.now();
    const e = await rejection(session.scan("x", "p"));
    await session.close();
    assert.equal(e.code, "ABORTED");
    assert.ok(Date.now() - t0 < 3_000, "ended by the abort, not by the per-file timeout");
  });

  test("the per-push timeout terminates a worker that is stuck inside a call", async () => {
    const session = await ScanSession.open(scanner("hangScan"), limits({ fileTimeoutMs: 6_000, totalTimeoutMs: 300 }));
    const t0 = Date.now();
    const e = await rejection(session.scan("x", "p"));
    await session.close();
    assert.equal(e.code, "UNSCANNABLE");
    assert.match(e.message, /for this push/);
    assert.ok(Date.now() - t0 < 3_000, "ended by the push timeout, not by the per-file timeout");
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
