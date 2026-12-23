// Egress proxy of one slot (spec 7.4). HTTP CONNECT only, exact "host:port" allowlist.
// The name is resolved here, every resolved address must be public, and the tunnel is opened to
// the address that was checked, never to the name again (DNS rebinding cannot swap it).
// The slot's --internal network is what enforces the block; this program is the only way out.
// Only node: modules, so the image needs no packages. Runs in the image as `node egress-proxy.ts`.
import dns from "node:dns/promises";
import net from "node:net";

export interface Resolved {
  address: string;
  family: number;
}
export interface ProxyOptions {
  allow: ReadonlySet<string>;
  lookup?: (host: string) => Promise<Resolved[]>;
  connect?: (address: string, port: number) => net.Socket;
  log?: (line: string) => void;
  headerTimeoutMs?: number;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
  drainTimeoutMs?: number;
  halfCloseTimeoutMs?: number;
  maxConnections?: number;
}

// Default of the half-close deadline and of the drain deadline: one source for the number in the text below and in the timers.
export const HALF_CLOSE_DEFAULT_MS = 30_000;
// What the half-close deadline does not do, pinned by a test (#137). After the proxy has read a client's FIN, Node no longer reads
// that socket, so a later client RST is not seen; only a write would show it, as EPIPE. The deadline is what closes the upstream.
export const HALF_CLOSE_LIMIT =
  `after the client's FIN was read, a client RST is not seen by the proxy; the half-close deadline (${HALF_CLOSE_DEFAULT_MS / 1000} s by default) closes the upstream`;

const BLOCKED_V4: Array<[string, number]> = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
const BLOCKED_V6: Array<[string, number]> = [
  ["::", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 32], ["2001:10::", 28],
  ["2001:20::", 28], ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10],
  ["ff00::", 8],
];
const blocklist = new net.BlockList();
for (const [a, p] of BLOCKED_V4) blocklist.addSubnet(a, p, "ipv4");
for (const [a, p] of BLOCKED_V6) blocklist.addSubnet(a, p, "ipv6");

// Groups of an IPv6 address, or undefined when it does not parse.
function groups6(ip: string): number[] | undefined {
  let s = ip;
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (tail) {
    const o = tail[1]!.split(".").map(Number);
    s = s.slice(0, -tail[1]!.length) + ((o[0]! << 8) | o[1]!).toString(16) + ":" + ((o[2]! << 8) | o[3]!).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return undefined;
  const all = [...head, ...Array<string>(fill).fill("0"), ...rest].map((g) => parseInt(g, 16));
  return all.length === 8 && all.every((g) => g >= 0 && g <= 0xffff) ? all : undefined;
}

// True when the address is not a plain public unicast address. Anything unparseable is blocked.
export function isBlockedAddress(raw: string): boolean {
  const ip = raw.split("%")[0]!;
  if (net.isIPv4(ip)) return blocklist.check(ip, "ipv4");
  if (!net.isIPv6(ip)) return true;
  const g = groups6(ip);
  if (!g) return true;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return blocklist.check(`${g[6]! >> 8}.${g[6]! & 255}.${g[7]! >> 8}.${g[7]! & 255}`, "ipv4");
  }
  return blocklist.check(g.map((x) => x.toString(16)).join(":"), "ipv6");
}

const defaultLookup = async (host: string): Promise<Resolved[]> =>
  (await dns.lookup(host, { all: true, verbatim: true })).map((a) => ({ address: a.address, family: a.family }));

function openTunnel(addrs: string[], port: number, opts: Required<Pick<ProxyOptions, "connect" | "connectTimeoutMs">>): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const tryAt = (i: number): void => {
      if (i >= addrs.length) return reject(new Error("no address reachable"));
      const up = opts.connect(addrs[i]!, port);
      const fail = (): void => { up.destroy(); tryAt(i + 1); };
      up.setTimeout(opts.connectTimeoutMs, fail);
      up.once("error", fail);
      up.once("connect", () => { up.removeListener("error", fail); up.setTimeout(0); resolve(up); });
    };
    tryAt(0);
  });
}

export function createProxy(options: ProxyOptions): net.Server {
  const lookup = options.lookup ?? defaultLookup;
  const connect = options.connect ?? ((address, port) => net.connect({ host: address, port }));
  const log = options.log ?? (() => {});
  const idleMs = options.idleTimeoutMs ?? 600_000;
  const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
  const drainMs = options.drainTimeoutMs ?? HALF_CLOSE_DEFAULT_MS;
  const halfCloseMs = options.halfCloseTimeoutMs ?? HALF_CLOSE_DEFAULT_MS;
  // allowHalfOpen (#128): a client may send its request, end() and wait for the reply. Without the flag Node ends the accepted
  // socket's write side the moment the client's FIN arrives, and the reply has nowhere to go. It is safe with the rest of this file:
  //  - the client's FIN reaches the upstream through pipe() (up.end()); the upstream decides when the tunnel ends. A client FIN no
  //    longer destroys the upstream at once. Instead it arms an absolute half-close deadline (halfCloseTimeoutMs): when the upstream
  //    has not closed by then, both sockets are destroyed. So a client that sent FIN to a silent upstream holds a slot for that long
  //    at most, not for the idle timeout. A reply still running when the deadline passes is cut. Limit: HALF_CLOSE_LIMIT above;
  //  - a half-closed client that never reads is closed by the idle timeout, and once the upstream is done by the drain deadline;
  //  - the upstream closing still ends the client (#123); an upstream error destroys both; a client error or reset destroys both at
  //    once when no FIN was read before it, and by the half-close deadline when one was (HALF_CLOSE_LIMIT);
  //  - a FIN before the request head is complete is handled here ("end" below), not by Node, so it does not hold a slot.
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    client.on("error", () => client.destroy());
    client.setTimeout(options.headerTimeoutMs ?? 10_000, () => client.destroy());
    const earlyEnd = (): void => { client.destroy(); };
    client.once("end", earlyEnd);
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf("\r\n\r\n");
      if (end < 0) {
        if (buf.length > 8192) { client.end("HTTP/1.1 431 Request Header Fields Too Large\r\n\r\n"); }
        return;
      }
      client.removeListener("data", onData);
      client.removeListener("end", earlyEnd);
      client.pause();
      const head = buf.subarray(0, end).toString("latin1");
      const rest = buf.subarray(end + 4);
      void handle(client, head, rest).catch(() => client.destroy());
    };
    client.on("data", onData);
  });
  server.maxConnections = options.maxConnections ?? 256;

  async function handle(client: net.Socket, head: string, rest: Buffer): Promise<void> {
    const m = /^CONNECT ([A-Za-z0-9.-]{1,253}):(\d{1,5}) HTTP\/1\.[01]$/.exec(head.split("\r\n", 1)[0]!);
    if (!m) { log(`DENY ${JSON.stringify(head.slice(0, 40))} not CONNECT`); client.end("HTTP/1.1 405 Method Not Allowed\r\n\r\n"); return; }
    const host = m[1]!.toLowerCase();
    const port = Number(m[2]);
    const target = `${host}:${port}`;
    if (!options.allow.has(target)) { log(`DENY ${target} not in allowlist`); client.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
    const found = await lookup(host);
    const blocked = found.filter((a) => isBlockedAddress(a.address));
    if (found.length === 0) { log(`ERROR ${target} no address`); client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); return; }
    if (blocked.length > 0) { log(`DENY ${target} resolves to non-public ${blocked.map((a) => a.address).join(",")}`); client.end("HTTP/1.1 403 Forbidden\r\n\r\n"); return; }
    const ordered = [...found].sort((a, b) => a.family - b.family).map((a) => a.address);
    let up: net.Socket;
    try {
      up = await openTunnel(ordered, port, { connect, connectTimeoutMs });
    } catch {
      log(`ERROR ${target} unreachable`); client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); return;
    }
    log(`ALLOW ${target} ${up.remoteAddress ?? ""}`);
    const close = (): void => { up.destroy(); client.destroy(); };
    // The upstream closing is not an error: what it sent may still sit in the client's write buffer (a slow client), so the
    // client is ended, which flushes that and then closes it. destroy() would drop those bytes. The idle timeout below still
    // bounds a client that never reads. client.end() is defensive: pipe() already ends the client when the upstream ends cleanly;
    // it matters only for an upstream that closes without an "end" event.
    // The idle timeout is reset by every byte a trickling client takes, so after the upstream is done the client also gets an
    // absolute deadline (#128): when it passes, both sockets are destroyed. The timer is cleared when the client closes.
    let drainTimer: NodeJS.Timeout | undefined;
    let halfCloseTimer: NodeJS.Timeout | undefined;
    const upstreamDone = (): void => {
      clearTimeout(halfCloseTimer);
      up.destroy();
      client.end();
      if (!drainTimer && !client.destroyed) drainTimer = setTimeout(close, drainMs).unref();
    };
    up.on("error", close);
    client.removeAllListeners("error");
    client.on("error", close);
    client.on("close", () => { clearTimeout(drainTimer); clearTimeout(halfCloseTimer); close(); });
    client.once("end", () => { if (!up.destroyed) halfCloseTimer = setTimeout(close, halfCloseMs).unref(); });
    up.on("close", upstreamDone);
    client.setTimeout(idleMs, close);
    up.setTimeout(idleMs, close);
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (rest.length > 0) up.write(rest);
    client.pipe(up);
    up.pipe(client);
    client.resume();
  }
  return server;
}

if (import.meta.main) {
  const allow = new Set((process.env["ALLOW"] ?? "").split(",").filter(Boolean));
  const port = Number(process.env["PORT"] ?? "3128");
  const server = createProxy({ allow, log: (l) => console.log(l) });
  server.listen(port, "0.0.0.0", () => console.log(`listening allow=${[...allow].join(" ")}`));
}
