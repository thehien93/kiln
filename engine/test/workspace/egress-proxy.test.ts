import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";
import { createProxy, isBlockedAddress } from "../../../kit/images/runner/egress-proxy.ts";
import type { Resolved } from "../../../kit/images/runner/egress-proxy.ts";

test("isBlockedAddress refuses private, loopback, link-local, metadata, reserved and mapped addresses", () => {
  const blocked = [
    "127.0.0.1", "127.8.9.10", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.15", "169.254.169.254", "169.254.170.2",
    "100.64.0.1", "0.250.250.254", "0.0.0.0", "198.18.0.1", "224.0.0.1", "240.0.0.1", "255.255.255.255",
    "::", "::1", "fe80::1", "febf::1", "fd00:ec2::254", "fc00::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1",
    "::ffff:a9fe:a9fe", "64:ff9b::7f00:1", "2002:7f00:1::", "::127.0.0.1", "not-an-ip", "", "fe80::1%eth0",
  ];
  for (const a of blocked) assert.equal(isBlockedAddress(a), true, `${a} must be blocked`);
});

test("isBlockedAddress lets public unicast addresses through", () => {
  for (const a of ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
    assert.equal(isBlockedAddress(a), false, `${a} must be allowed`);
  }
});

interface Rig {
  port: number;
  lookups: string[];
  connects: Array<{ address: string; port: number }>;
  upstreamGot: Buffer[];
  close: () => Promise<void>;
}

async function listen(server: net.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as net.AddressInfo).port;
}

async function rig(allow: string[], answers: Resolved[]): Promise<Rig> {
  const upstreamGot: Buffer[] = [];
  const upstream = net.createServer((s) => {
    s.on("data", (d) => { upstreamGot.push(d); s.write(d); });
    s.on("error", () => {});
  });
  const upPort = await listen(upstream);
  const lookups: string[] = [];
  const connects: Rig["connects"] = [];
  const proxy = createProxy({
    allow: new Set(allow),
    lookup: async (h) => { lookups.push(h); return answers; },
    // The stub connects to the local upstream whatever address was asked, and records what was asked.
    connect: (address, port) => { connects.push({ address, port }); return net.connect({ host: "127.0.0.1", port: upPort }); },
    headerTimeoutMs: 500,
  });
  const port = await listen(proxy);
  return { port, lookups, connects, upstreamGot, close: async () => { proxy.close(); upstream.close(); } };
}

function talk(port: number, parts: Array<string | Buffer>, wait = 100): Promise<Buffer> {
  return new Promise((resolve) => {
    const c = net.connect({ host: "127.0.0.1", port });
    const got: Buffer[] = [];
    c.on("data", (d) => got.push(d));
    c.on("error", () => {});
    c.on("close", () => resolve(Buffer.concat(got)));
    void (async () => {
      for (const p of parts) { c.write(p); await new Promise((r) => setTimeout(r, wait)); }
      setTimeout(() => c.destroy(), 300);
    })();
  });
}

const status = (b: Buffer): string => b.toString("latin1").split("\r\n", 1)[0] ?? "";
const PUBLIC: Resolved[] = [{ address: "93.184.216.34", family: 4 }];

test("an allowlisted name with a public answer is tunnelled to the address that was checked, resolved once", async () => {
  const r = await rig(["api.test:443"], PUBLIC);
  try {
    const out = await talk(r.port, ["CONNECT API.test:443 HTTP/1.1\r\nHost: api.test:443\r\n\r\n", "hello"]);
    assert.match(status(out), /^HTTP\/1\.1 200/);
    assert.ok(out.toString("latin1").endsWith("hello"), "bytes flow both ways");
    assert.deepEqual(r.connects, [{ address: "93.184.216.34", port: 443 }]);
    assert.deepEqual(r.lookups, ["api.test"]);
  } finally { await r.close(); }
});

test("DNS rebinding: one private address in the answer refuses the whole request and nothing is dialled", async () => {
  for (const answers of [
    [{ address: "127.0.0.1", family: 4 }],
    [{ address: "93.184.216.34", family: 4 }, { address: "169.254.169.254", family: 4 }],
    [{ address: "::ffff:10.0.0.1", family: 6 }],
  ]) {
    const r = await rig(["api.test:443"], answers);
    try {
      const out = await talk(r.port, ["CONNECT api.test:443 HTTP/1.1\r\n\r\n"]);
      assert.match(status(out), /^HTTP\/1\.1 403/);
      assert.deepEqual(r.connects, []);
    } finally { await r.close(); }
  }
});

test("only exact host:port from the allowlist, only CONNECT, header framing is enforced", async () => {
  const r = await rig(["api.test:443"], PUBLIC);
  try {
    assert.match(status(await talk(r.port, ["CONNECT other.test:443 HTTP/1.1\r\n\r\n"])), / 403/);
    assert.match(status(await talk(r.port, ["CONNECT api.test:80 HTTP/1.1\r\n\r\n"])), / 403/);
    assert.match(status(await talk(r.port, ["CONNECT sub.api.test:443 HTTP/1.1\r\n\r\n"])), / 403/);
    assert.match(status(await talk(r.port, ["GET http://api.test/ HTTP/1.1\r\n\r\n"])), / 405/);
    assert.match(status(await talk(r.port, [Buffer.alloc(9000, 0x61)])), / 431/);
    assert.deepEqual(r.connects, []);
    const split = await talk(r.port, ["CONNECT api.test", ":443 HTTP/1.1\r", "\n\r\n"]);
    assert.match(status(split), / 200/, "a header split over several packets still parses");
    const early = await talk(r.port, ["CONNECT api.test:443 HTTP/1.1\r\n\r\nEARLY"]);
    assert.match(status(early), / 200/);
    assert.ok(r.upstreamGot.some((b) => b.toString().includes("EARLY")), "bytes after the header are not dropped");
  } finally { await r.close(); }
});
