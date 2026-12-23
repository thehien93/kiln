import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { createProxy } from "../../../kit/images/runner/egress-proxy.ts";

// Issue #123. When the upstream sends its last bytes and closes, the proxy must deliver every byte it has read to a client
// that reads slowly, and only then close the client. A real socket makes this race rare (the kernel buffers absorb most of it:
// a 30 MB transfer lost 8 to 50 KB about one run in three, a 12 MB one never), so the tests make the client slow at the stream
// level, which is what a client with a full receive buffer looks like to the proxy: each write to the client socket completes
// only after `writeDelayMs`. Writes are `Writable._write` and `_writev` of the accepted socket; nothing else is touched.
async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as net.AddressInfo).port;
}

type WriteFn = (chunk: unknown, enc: BufferEncoding | undefined, cb: (e?: Error | null) => void) => void;
type Slowable = { _write: WriteFn; _writev?: (chunks: unknown, cb: (e?: Error | null) => void) => void };

function slowWrites(sock: net.Socket, delayMs: number): void {
  const s = sock as unknown as Slowable;
  const write = s._write.bind(sock);
  let first = true; // the "200 Connection Established" line is the first write and is not slowed
  s._write = (chunk, enc, cb) => {
    if (first) { first = false; write(chunk, enc, cb); return; }
    setTimeout(() => write(chunk, enc, cb), delayMs).unref();
  };
  const writev = s._writev?.bind(sock);
  if (writev) s._writev = (chunks, cb) => { setTimeout(() => writev(chunks, cb), delayMs).unref(); };
}

interface Outcome { head: string; body: number; closedAfterMs: number }

async function run(opts: { chunks: number[]; ending: "end" | "destroy"; writeDelayMs: number; idleTimeoutMs?: number }): Promise<Outcome> {
  const upstream = net.createServer((s) => {
    s.on("error", () => {});
    for (const n of opts.chunks.slice(0, -1)) s.write(Buffer.alloc(n, 0x61));
    const last = Buffer.alloc(opts.chunks.at(-1)!, 0x61);
    // "destroy" closes the socket (no FIN handshake of its own) only once the last bytes have left this process.
    if (opts.ending === "end") s.end(last); else s.write(last, () => s.destroy());
  });
  const upPort = await listen(upstream);
  const proxy = createProxy({
    allow: new Set(["api.test:443"]),
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    connect: () => net.connect({ host: "127.0.0.1", port: upPort }),
    headerTimeoutMs: 10_000, idleTimeoutMs: opts.idleTimeoutMs ?? 20_000,
  });
  proxy.on("connection", (sock: net.Socket) => slowWrites(sock, opts.writeDelayMs));
  const port = await listen(proxy);
  try {
    return await new Promise<Outcome>((resolve, reject) => {
      const c = net.connect({ host: "127.0.0.1", port });
      const got: Buffer[] = [];
      const t0 = Date.now();
      const timer = setTimeout(() => reject(new Error("the client never saw the connection close")), 15_000);
      c.on("error", () => {});
      c.on("data", (d) => got.push(d));
      c.on("close", () => {
        clearTimeout(timer);
        const all = Buffer.concat(got);
        const end = all.indexOf("\r\n\r\n");
        resolve({ head: all.subarray(0, end).toString("latin1"), body: all.length - end - 4, closedAfterMs: Date.now() - t0 });
      });
      c.write("CONNECT api.test:443 HTTP/1.1\r\n\r\n");
    });
  } finally { proxy.close(); upstream.close(); }
}

test("an upstream that writes its last bytes and ends is delivered whole to a slow client", async () => {
  const chunks = [8192, 8192, 8192, 8192, 4000];
  const total = chunks.reduce((a, b) => a + b, 0);
  const r = await run({ chunks, ending: "end", writeDelayMs: 60 });
  assert.match(r.head, /^HTTP\/1\.1 200/);
  assert.equal(r.body, total, `the client got ${r.body} of ${total} bytes`);
});

test("one chunk below the stream buffer is delivered too, and the client is closed after the last byte", async () => {
  const r = await run({ chunks: [30_000], ending: "end", writeDelayMs: 150 });
  assert.equal(r.body, 30_000, `the client got ${r.body} of 30000 bytes`);
  assert.ok(r.closedAfterMs >= 100, `the client was closed after ${r.closedAfterMs} ms, before the slow write finished`);
});

test("an upstream that is destroyed after its writes (not ended) still gets its bytes delivered", async () => {
  const r = await run({ chunks: [8192, 8192, 4000], ending: "destroy", writeDelayMs: 60 });
  assert.equal(r.body, 20_384, `the client got ${r.body} of 20384 bytes`);
});

test("guard: a client that never takes the bytes is still closed by the idle timeout, so ending the client does not keep a slot open", async () => {
  const r = await run({ chunks: [8192, 8192], ending: "end", writeDelayMs: 60_000, idleTimeoutMs: 300 });
  assert.ok(r.body < 16_384, "the bytes never reached the client");
  assert.ok(r.closedAfterMs < 3_000, `closed after ${r.closedAfterMs} ms`);
});

test("guard: an upstream that fails with an error closes the client at once, without waiting for its slow writes", async () => {
  // The bytes reach the proxy and sit in the slow client write before the reset arrives.
  const upstream = net.createServer((s) => { s.on("error", () => {}); s.write(Buffer.alloc(8192, 0x61), () => setTimeout(() => s.resetAndDestroy(), 100)); });
  const upPort = await listen(upstream);
  const proxy = createProxy({ allow: new Set(["api.test:443"]), lookup: async () => [{ address: "93.184.216.34", family: 4 }], connect: () => net.connect({ host: "127.0.0.1", port: upPort }), idleTimeoutMs: 20_000 });
  proxy.on("connection", (sock: net.Socket) => slowWrites(sock, 60_000));
  const port = await listen(proxy);
  try {
    const closed = await new Promise<number>((resolve, reject) => {
      const c = net.connect({ host: "127.0.0.1", port });
      const t0 = Date.now();
      const timer = setTimeout(() => reject(new Error("client still open after a reset upstream")), 5_000);
      c.on("error", () => {});
      c.on("data", () => {});
      c.on("close", () => { clearTimeout(timer); resolve(Date.now() - t0); });
      c.write("CONNECT api.test:443 HTTP/1.1\r\n\r\n");
    });
    assert.ok(closed < 5_000, `closed after ${closed} ms`);
  } finally { proxy.close(); upstream.close(); }
});

// The upstream keeps its half-open sockets and ignores a FIN, so the only thing that can close the proxy's upstream connection is
// the proxy's own handler for the client leaving. Since #128 a client FIN no longer is such a handler: it is a half-close, forwarded
// to the upstream, and the tunnel then ends when the upstream ends or the idle timeout (300 ms here) fires. A reset still closes at once. The proxy-side upstream socket is the one `connect` returned; the test waits
// for its `close` event (the 5 s timer only turns a hang into a failure).
async function clientLeaves(how: "fin" | "rst"): Promise<void> {
  const upstream = net.createServer({ allowHalfOpen: true }, (s) => { s.on("error", () => {}); s.resume(); });
  const upPort = await listen(upstream);
  let proxyUp!: net.Socket;
  let upClosed!: () => void;
  const closed = new Promise<void>((r) => { upClosed = r; });
  const proxy = createProxy({
    allow: new Set(["api.test:443"]),
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    connect: () => { proxyUp = net.connect({ host: "127.0.0.1", port: upPort }); proxyUp.on("close", upClosed); return proxyUp; },
    headerTimeoutMs: 20_000, idleTimeoutMs: how === "fin" ? 300 : 20_000,
  });
  const port = await listen(proxy);
  try {
    const c = net.connect({ host: "127.0.0.1", port });
    c.on("error", () => {});
    c.on("data", () => {});
    c.once("data", () => { if (how === "fin") c.end(); else c.resetAndDestroy(); });
    c.write("CONNECT api.test:443 HTTP/1.1\r\n\r\n");
    await Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error(`the proxy's upstream stayed open after the client sent ${how}`)), 5_000).unref())]);
    assert.equal(proxyUp.destroyed, true);
  } finally { proxy.close(); upstream.close(); }
}

test("a client that half-closes (FIN) gets its upstream closed by the idle timeout when the upstream ignores the FIN", async () => { await clientLeaves("fin"); });

test("a client that resets (RST) closes the proxy's upstream connection although the upstream ignores FIN", async () => { await clientLeaves("rst"); });
