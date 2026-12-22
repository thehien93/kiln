import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { createProxy } from "../../../kit/images/runner/egress-proxy.ts";

// Issue #123: when the upstream sends its last bytes and closes, the proxy must deliver every byte it has read to a client
// that reads slowly, and only then close the client. The upstream here writes N bytes and ends at once; the client pauses
// and reads in small steps, so most of the data sits in the proxy's write buffer when the upstream's `close` arrives.
async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as net.AddressInfo).port;
}

async function viaProxy(total: number, readChunk: number, readDelayMs: number, upstreamEnds: "end" | "destroy"): Promise<{ received: number; head: string; upstreamWrote: number; clientClosed: boolean }> {
  const payload = Buffer.alloc(total, 0x61);
  let wrote = 0;
  const upstream = net.createServer((s) => {
    s.on("error", () => {});
    s.write(payload, () => { wrote = total; });
    if (upstreamEnds === "end") s.end(); else s.destroySoon();
  });
  const upPort = await listen(upstream);
  const proxy = createProxy({
    allow: new Set(["api.test:443"]),
    lookup: async () => [{ address: "93.184.216.34", family: 4 }],
    connect: () => net.connect({ host: "127.0.0.1", port: upPort }),
    headerTimeoutMs: 2_000, idleTimeoutMs: 20_000,
  });
  const port = await listen(proxy);
  try {
    return await new Promise((resolve, reject) => {
      const c = net.connect({ host: "127.0.0.1", port });
      let got = 0;
      let head = "";
      let headDone = false;
      let acc = Buffer.alloc(0);
      c.on("error", reject);
      c.write("CONNECT api.test:443 HTTP/1.1\r\n\r\n");
      c.pause();
      const timer = setTimeout(() => reject(new Error("the client never saw the connection close")), 30_000);
      c.on("close", () => { clearTimeout(timer); resolve({ received: got, head, upstreamWrote: wrote, clientClosed: true }); });
      const pump = (): void => {
        const chunk = c.read(readChunk) as Buffer | null;
        if (chunk !== null) {
          if (!headDone) {
            acc = Buffer.concat([acc, chunk]);
            const end = acc.indexOf("\r\n\r\n");
            if (end >= 0) { headDone = true; head = acc.subarray(0, end).toString("latin1"); got += acc.length - end - 4; }
          } else got += chunk.length;
        }
        if (c.readableEnded || c.destroyed) return;
        setTimeout(pump, readDelayMs);
      };
      c.on("readable", () => {});
      setTimeout(pump, readDelayMs);
    });
  } finally { proxy.close(); upstream.close(); }
}

test("an upstream that writes its last bytes and ends is delivered whole to a slow client", async () => {
  const total = 6 * 1024 * 1024;
  const r = await viaProxy(total, 64 * 1024, 2, "end");
  assert.match(r.head, /^HTTP\/1\.1 200/);
  assert.equal(r.received, total, `the client got ${r.received} of ${total} bytes`);
});

test("the same when the upstream closes with destroySoon (flush, then close)", async () => {
  const total = 6 * 1024 * 1024;
  const r = await viaProxy(total, 64 * 1024, 2, "destroy");
  assert.equal(r.received, total, `the client got ${r.received} of ${total} bytes`);
});
