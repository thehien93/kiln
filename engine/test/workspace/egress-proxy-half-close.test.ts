import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { createProxy, HALF_CLOSE_DEFAULT_MS, HALF_CLOSE_LIMIT } from "../../../kit/images/runner/egress-proxy.ts";
import type { ProxyOptions } from "../../../kit/images/runner/egress-proxy.ts";

// Issue #128. A client may send its request, half-close (FIN) and wait for the reply. Every wait below is on an event; the 5 s and
// 15 s timers only turn a hang into a failure and never decide an outcome.
const HANG_MS = 15_000;
const REPLY = Buffer.from("REPLY-" + "r".repeat(40_000));

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as net.AddressInfo).port;
}

function hang<T>(p: Promise<T>, what: string): Promise<T> {
  let t!: NodeJS.Timeout;
  const guard = new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(what)), HANG_MS); t.unref(); });
  return Promise.race([p, guard]).finally(() => clearTimeout(t));
}

interface Rig { port: number; proxyUp: () => net.Socket; stop: () => void }

async function rig(upstreamHandler: (s: net.Socket) => void, extra: Partial<ProxyOptions> = {}, onClient?: (s: net.Socket) => void): Promise<Rig> {
  const upstream = net.createServer({ allowHalfOpen: true }, (s) => { s.on("error", () => {}); upstreamHandler(s); });
  const upPort = await listen(upstream);
  let up: net.Socket | undefined;
  const proxy = createProxy({
    allow: new Set(["api.test:443"]),
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    connect: () => { up = net.connect({ host: "127.0.0.1", port: upPort }); return up; },
    headerTimeoutMs: 20_000, idleTimeoutMs: 20_000, ...extra,
  });
  if (onClient) proxy.on("connection", onClient);
  const port = await listen(proxy);
  return { port, proxyUp: () => up!, stop: () => { proxy.close(); upstream.close(); } };
}

// Resolves with what the client received after the 200 line, once the connection is closed.
function session(port: number, onHead: (c: net.Socket) => void, opts: { pipelined?: string } = {}): Promise<{ body: Buffer; ms: number }> {
  return new Promise((resolve) => {
    const c = net.connect({ host: "127.0.0.1", port, allowHalfOpen: true });
    const got: Buffer[] = [];
    const t0 = Date.now();
    let headDone = false;
    c.on("error", () => {});
    c.on("end", () => c.end()); // a polite client answers the proxy's FIN, so the socket can close
    c.on("data", (d) => {
      got.push(d);
      if (!headDone && Buffer.concat(got).includes("\r\n\r\n")) { headDone = true; onHead(c); }
    });
    c.on("close", () => {
      const all = Buffer.concat(got);
      resolve({ body: all.subarray(all.indexOf("\r\n\r\n") + 4), ms: Date.now() - t0 });
    });
    c.write("CONNECT api.test:443 HTTP/1.1\r\n\r\n" + (opts.pipelined ?? ""));
    if (opts.pipelined !== undefined) c.end();
  });
}

// An upstream that answers only after it has seen the end of the request, so only a proxy that forwards the FIN and keeps the
// client's write side open can deliver the reply.
function answerAfterEnd(s: net.Socket): void {
  const seen: Buffer[] = [];
  s.on("data", (d) => seen.push(d));
  s.on("end", () => { assert.equal(Buffer.concat(seen).toString(), "REQ"); s.end(REPLY); });
}

test("a client that sends its request and half-closes gets the whole reply, then the close", async () => {
  const r = await rig(answerAfterEnd);
  try {
    const out = await hang(session(r.port, (c) => { c.write("REQ"); c.end(); }), "no close after a half-close");
    assert.equal(out.body.length, REPLY.length, `the client got ${out.body.length} of ${REPLY.length} bytes`);
    assert.ok(out.body.equals(REPLY));
  } finally { r.stop(); }
});

test("the request and the FIN sent in the same packet as the CONNECT head are forwarded and answered", async () => {
  const r = await rig(answerAfterEnd);
  try {
    const out = await hang(session(r.port, () => {}, { pipelined: "REQ" }), "no close after a pipelined half-close");
    assert.ok(out.body.equals(REPLY), `the client got ${out.body.length} of ${REPLY.length} bytes`);
  } finally { r.stop(); }
});

test("a half-closed client that never reads is closed by the idle timeout", async () => {
  // Writes to the client never complete (the stub), the upstream replies after the end of the request and then stays open.
  // Only the "200" line is written; every later write to the client never completes.
  const stuck = (s: net.Socket): void => {
    const w = s as unknown as { _write: (...a: unknown[]) => void };
    const orig = w._write.bind(s);
    let first = true;
    w._write = (...a) => { if (first) { first = false; orig(...a); } };
  };
  const r = await rig((s) => { s.on("data", () => {}); s.on("end", () => s.write(Buffer.alloc(8192, 0x61))); }, { idleTimeoutMs: 300 }, stuck);
  try {
    const out = await hang(session(r.port, (c) => { c.write("REQ"); c.end(); }), "the idle timeout did not close a half-closed client");
    assert.equal(out.body.length, 0);
  } finally { r.stop(); }
});

test("a client FIN reaches the upstream, and an upstream that ignores it is closed by the idle timeout when the half-close deadline is far", async () => {
  let sawEnd!: () => void;
  const ended = new Promise<void>((r) => { sawEnd = r; });
  const r = await rig((s) => { s.on("data", () => {}); s.on("end", sawEnd); }, { idleTimeoutMs: 300, halfCloseTimeoutMs: 600_000 });
  try {
    const out = hang(session(r.port, (c) => c.end()), "the idle timeout did not close the tunnel");
    await hang(ended, "the upstream never saw the client's FIN");
    await out;
    assert.equal(r.proxyUp().destroyed, true);
  } finally { r.stop(); }
});

test("a FIN before the request head is complete closes the client at once and opens no tunnel", async () => {
  let connects = 0;
  const upstream = net.createServer(() => {});
  const upPort = await listen(upstream);
  const proxy = createProxy({ allow: new Set(["api.test:443"]), lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    connect: () => { connects++; return net.connect({ host: "127.0.0.1", port: upPort }); }, headerTimeoutMs: 20_000 });
  const port = await listen(proxy);
  try {
    await hang(new Promise<void>((resolve) => {
      const c = net.connect({ host: "127.0.0.1", port, allowHalfOpen: true });
      c.on("error", () => {});
      c.on("data", () => {});
      c.on("close", () => resolve());
      c.write("CONNECT api.te");
      c.end();
    }), "a FIN inside the head held the connection open");
    assert.equal(connects, 0);
  } finally { proxy.close(); upstream.close(); }
});

test("a half-closed client whose upstream is then reset is closed at once", async () => {
  const r = await rig((s) => { s.on("data", () => {}); s.on("end", () => s.resetAndDestroy()); });
  try {
    await hang(session(r.port, (c) => c.end()), "an upstream reset did not close a half-closed client");
  } finally { r.stop(); }
});

// Limit of the half-close deadline (#137). After the proxy has read the client's FIN, the socket is not read any more, so a later
// RST is not seen on the read side: on Linux (probe in a node:24 container) and on macOS alike, the next event is EPIPE on the next
// write, and without a write nothing happens. The proxy therefore does not notice such a reset itself; the half-close deadline
// closes the upstream. The test waits until the upstream has seen the FIN (so the proxy has read it), resets the client, and waits
// for the upstream's close, which can only come from the injected 300 ms deadline (idle is 20 s). Red without the deadline.
test("a client RST after its FIN was read is noticed only through the half-close deadline, which closes the upstream", async () => {
  let saw!: () => void;
  const sawEnd = new Promise<void>((res) => { saw = res; });
  const r = await rig((s) => { s.resume(); s.on("end", saw); }, { halfCloseTimeoutMs: 300, idleTimeoutMs: 20_000 });
  try {
    let client!: net.Socket;
    const out = session(r.port, (c) => { client = c; c.end(); });
    await hang(sawEnd, "the upstream never saw the client's FIN");
    client.resetAndDestroy();
    await hang(out, "no close after the reset");
    await hang(new Promise<void>((res) => { if (r.proxyUp().destroyed) res(); else r.proxyUp().once("close", () => res()); }), "the proxy's upstream stayed open after the reset");
  } finally { r.stop(); }
});

// A client that takes one byte per interval after the upstream is done (M3 of the review of #129).
function trickle(sock: net.Socket, intervalMs: number): void {
  const s = sock as unknown as { _write: (c: Buffer, e: BufferEncoding | undefined, cb: (e?: Error | null) => void) => void; _writev?: unknown };
  const write = s._write.bind(sock);
  let first = true;
  s._writev = undefined; // every chunk goes through _write, which is split into one-byte writes
  s._write = (chunk, enc, cb) => {
    if (first) { first = false; write(chunk, enc, cb); return; }
    let i = 0;
    const next = (e?: Error | null): void => {
      if (e || i >= chunk.length) { cb(e); return; }
      const b = chunk.subarray(i, ++i);
      setTimeout(() => write(b, enc, next), intervalMs).unref();
    };
    next();
  };
}

test("a client that takes one byte per interval after the upstream closed is destroyed at the drain deadline", async () => {
  const r = await rig((s) => s.end(Buffer.alloc(4000, 0x61)), { drainTimeoutMs: 400, idleTimeoutMs: 60_000 }, (s) => trickle(s, 10));
  try {
    const out = await hang(session(r.port, () => {}), "the trickling client was never closed");
    assert.ok(out.body.length > 0 && out.body.length < 4000, `got ${out.body.length} of 4000 bytes`);
    assert.ok(out.ms >= 400, `closed after ${out.ms} ms, before the deadline`);
  } finally { r.stop(); }
});

test("a client that drains within the deadline still gets every byte", async () => {
  const r = await rig((s) => s.end(Buffer.alloc(300, 0x61)), { drainTimeoutMs: 30_000, idleTimeoutMs: 60_000 }, (s) => trickle(s, 1));
  try {
    const out = await hang(session(r.port, () => {}), "no close");
    assert.equal(out.body.length, 300);
  } finally { r.stop(); }
});

// The drain timer is observed through the timer functions themselves: every setTimeout of the proxy that is not its own socket
// timeout is recorded with its delay, so a deadline that is never armed, armed with the wrong delay, kept alive, armed for a client
// that is already gone or never cleared is seen without waiting for it to fire. Only the proxy under test runs while the spy is on.
interface Armed { delay: number; timer: NodeJS.Timeout; cleared: boolean }
async function withTimerSpy(body: (armed: Armed[]) => Promise<void>): Promise<void> {
  const armed: Armed[] = [];
  const set = globalThis.setTimeout;
  const clear = globalThis.clearTimeout;
  globalThis.setTimeout = ((fn: () => void, delay?: number, ...a: unknown[]) => {
    const timer = (set as (...x: unknown[]) => NodeJS.Timeout)(fn, delay, ...a);
    if (delay === 30_000 || delay === 123_457) armed.push({ delay, timer, cleared: false });
    return timer;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((t?: NodeJS.Timeout) => { for (const x of armed) if (x.timer === t) x.cleared = true; clear(t); }) as typeof clearTimeout;
  try { await body(armed); } finally { globalThis.setTimeout = set; globalThis.clearTimeout = clear; }
}

test("the drain deadline defaults to 30 s, does not keep the process alive, and is cleared when the client closes", async () => {
  await withTimerSpy(async (armed) => {
    let proxyClientClosed!: () => void;
    const gone = new Promise<void>((res) => { proxyClientClosed = res; });
    // This listener runs before the proxy's own, so the check waits one more turn of the event loop.
    const r = await rig((s) => s.end(Buffer.alloc(100, 0x61)), {}, (c) => c.once("close", () => setImmediate(proxyClientClosed)));
    try {
      await hang(session(r.port, () => {}), "no close");
      await hang(gone, "the proxy's client socket never closed");
      const mine = armed.filter((a) => a.delay === 30_000);
      assert.equal(mine.length, 1);
      assert.equal(mine[0]!.timer.hasRef(), false);
      assert.equal(mine[0]!.cleared, true);
    } finally { r.stop(); }
  });
});

test("an explicit drainTimeoutMs is the delay of the deadline", async () => {
  await withTimerSpy(async (armed) => {
    const r = await rig((s) => s.end(Buffer.alloc(100, 0x61)), { drainTimeoutMs: 123_457 });
    try {
      await hang(session(r.port, () => {}), "no close");
      assert.equal(armed.filter((a) => a.delay === 123_457).length, 1);
    } finally { r.stop(); }
  });
});

test("no drain deadline is armed for a client that is already gone when the upstream closes", async () => {
  await withTimerSpy(async (armed) => {
    const r = await rig((s) => s.resume());
    try {
      await hang(session(r.port, (c) => c.resetAndDestroy()), "no close after a reset");
      await hang(new Promise<void>((res) => { if (r.proxyUp().destroyed) res(); else r.proxyUp().once("close", () => res()); }), "upstream open");
      assert.equal(armed.length, 0, "a deadline was armed for a destroyed client");
    } finally { r.stop(); }
  });
});

test("a half-closing client whose upstream replies in slow pieces, within the deadline, still gets the whole reply", async () => {
  const pieces = ["one-", "two-", "three"];
  const r = await rig((s) => {
    s.resume();
    s.on("end", () => {
      let i = 0;
      const next = (): void => { if (i < pieces.length - 1) { s.write(pieces[i++]!); setTimeout(next, 50).unref(); } else s.end(pieces[i]!); };
      next();
    });
  }, { halfCloseTimeoutMs: 10_000 });
  try {
    const out = await hang(session(r.port, (c) => c.end()), "no close");
    assert.equal(out.body.toString(), "one-two-three");
  } finally { r.stop(); }
});

test("the half-close deadline defaults to 30 s, is unref'd, and is cleared when the upstream closes", async () => {
  await withTimerSpy(async (armed) => {
    let up!: net.Socket;
    let saw!: () => void;
    const sawEnd = new Promise<void>((res) => { saw = res; });
    const r = await rig((s) => { up = s; s.resume(); s.on("end", saw); });
    try {
      const out = hang(session(r.port, (c) => c.end()), "no close");
      await hang(sawEnd, "the upstream never saw the FIN");
      const mine = armed.filter((a) => a.delay === 30_000);
      assert.equal(mine.length, 1);
      assert.equal(mine[0]!.timer.hasRef(), false);
      assert.equal(mine[0]!.cleared, false);
      up.end();
      await hang(out, "no close after the upstream ended");
      await hang(new Promise<void>((res) => setImmediate(res)), "tick");
      assert.equal(mine[0]!.cleared, true);
    } finally { r.stop(); }
  });
});

test("an explicit halfCloseTimeoutMs is the delay of the half-close deadline, and the upstream is not cleared early", async () => {
  await withTimerSpy(async (armed) => {
    let saw!: () => void;
    const sawEnd = new Promise<void>((res) => { saw = res; });
    const r = await rig((s) => { s.resume(); s.on("end", () => { saw(); }); }, { halfCloseTimeoutMs: 123_457, idleTimeoutMs: 700 });
    try {
      const out = hang(session(r.port, (c) => c.end()), "no close");
      await hang(sawEnd, "the upstream never saw the FIN");
      assert.equal(armed.filter((a) => a.delay === 123_457).length, 1);
      await out; // closed by the idle timeout, which ends the test
    } finally { r.stop(); }
  });
});

// The statement of the limit is pinned in full, and the number in it is the delay that the timers really get (L113).
test("the limit of the half-close deadline is stated, and its number is the default delay of both deadlines", async () => {
  assert.equal(HALF_CLOSE_LIMIT, "after the client's FIN was read, a client RST is not seen by the proxy; the half-close deadline (30 s by default) closes the upstream");
  assert.equal(HALF_CLOSE_DEFAULT_MS, 30_000);
  await withTimerSpy(async (armed) => {
    let saw!: () => void;
    const sawEnd = new Promise<void>((res) => { saw = res; });
    const r = await rig((s) => { s.resume(); s.on("end", saw); }, { idleTimeoutMs: 300 });
    try {
      const out = hang(session(r.port, (c) => c.end()), "no close");
      await hang(sawEnd, "the upstream never saw the FIN");
      assert.deepEqual(armed.map((a) => a.delay), [HALF_CLOSE_DEFAULT_MS]);
      await out;
    } finally { r.stop(); }
  });
});
