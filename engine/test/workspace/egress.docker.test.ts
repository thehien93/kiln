import assert from "node:assert/strict";
import net from "node:net";
import os from "node:os";
import { after, before, describe, test } from "node:test";
import { createContainer, createSlot, destroySlot, execInContainer, startContainer } from "../../src/workspace/index.ts";
import type { Slot } from "../../src/workspace/index.ts";
import { docker } from "../../src/workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "./docker-helpers.ts";
import type { TestEnv } from "./docker-helpers.ts";

// Client run inside the runner: CONNECT through $HTTPS_PROXY to argv[1], print the status line, then
// (if asked) a TLS handshake plus HTTP status through the tunnel.
const CONNECT = `
const net = require("node:net"), tls = require("node:tls");
const [target, tlsHost] = process.argv.slice(1);
const p = new URL(process.env.HTTPS_PROXY);
const s = net.connect(Number(p.port), p.hostname);
s.setTimeout(15000, () => { console.log("TIMEOUT"); process.exit(0); });
s.on("error", (e) => { console.log("ERR " + e.code); process.exit(0); });
s.write("CONNECT " + target + " HTTP/1.1\\r\\nHost: " + target + "\\r\\n\\r\\n");
s.once("data", (d) => {
  const line = d.toString().split("\\r\\n")[0]; console.log(line);
  if (!tlsHost || !line.includes(" 200")) return process.exit(0);
  const t = tls.connect({ socket: s, servername: tlsHost });
  t.on("secureConnect", () => t.write("GET / HTTP/1.1\\r\\nHost: " + tlsHost + "\\r\\nConnection: close\\r\\n\\r\\n"));
  t.once("data", (x) => { console.log("TLS " + x.toString().split("\\r\\n")[0]); process.exit(0); });
  t.on("error", (e) => { console.log("TLSERR " + e.code); process.exit(0); });
});`;

const DIRECT = `
const net = require("node:net");
const [host, port] = process.argv.slice(1);
const s = net.connect({ host, port: Number(port), timeout: 4000 });
s.on("connect", () => { console.log("connected"); process.exit(0); });
s.on("timeout", () => { console.log("timeout"); process.exit(0); });
s.on("error", (e) => { console.log("error " + e.code); process.exit(0); });`;

// Run in a plain bridge container: try the bridge gateway and the host-gateway name, print outcomes as JSON.
const CONTROL = `
const net = require("node:net"), dns = require("node:dns");
const [gw, port] = process.argv.slice(1);
const out = {};
const tryOne = (h) => new Promise((res) => {
  const s = net.connect({ host: h, port: Number(port), timeout: 4000 });
  s.on("connect", () => { out[h] = "connected"; s.destroy(); res(); });
  s.on("timeout", () => { out[h] = "timeout"; s.destroy(); res(); });
  s.on("error", (e) => { out[h] = "error " + e.code; res(); });
});
dns.lookup("host.docker.internal", async (e, ip) => {
  await tryOne(gw);
  if (!e) await tryOne(ip);
  console.log(JSON.stringify(out));
});`;

let t: TestEnv;
let project: string;
let slot: Slot;

before(async () => {
  t = await setupTestEnv();
  project = `t${t.id}`;
  slot = await createSlot({
    projectId: project, slotId: t.newSlotId(), mirrorPath: t.mirror, env: {}, image: t.image, labels: t.labels,
    noProxy: ["app"],
    allowlist: ["registry.npmjs.org:443", "localhost:8080", "169.254.169.254:80", "192.168.1.1:80", "10.255.255.1:443"],
  });
}, { timeout: 25 * 60_000 });
after(async () => {
  await destroySlot(project, slot.slotId).catch(() => {});
  await t.cleanup();
});

const node = async (script: string, ...args: string[]): Promise<string> =>
  (await execInContainer(slot.runner, { args: ["node", "-e", script, ...args], timeoutMs: 30_000 })).stdout.toString().trim();

describe("egress allowlist (spec 7.4, I1)", () => {
  test("allowed: CONNECT to an allowlisted host:port opens a tunnel (real TLS to registry.npmjs.org; needs network)", async () => {
    const out = await node(CONNECT, "registry.npmjs.org:443", "registry.npmjs.org");
    assert.match(out, /^HTTP\/1\.1 200 Connection Established\nTLS HTTP\/1\.1 \d{3}/);
  });

  test("denied: other hosts, the right host on the wrong port, other methods", async () => {
    assert.match(await node(CONNECT, "example.org:443"), /^HTTP\/1\.1 403/);
    assert.match(await node(CONNECT, "registry.npmjs.org:80"), /^HTTP\/1\.1 403/);
    assert.match(await node(CONNECT, "api.github.com:443"), /^HTTP\/1\.1 403/);
    assert.match(await node(CONNECT, "1.1.1.1:443"), /^HTTP\/1\.1 403/);
  });

  test("allowlisted names or literals that are private, loopback, link-local or metadata addresses are refused after resolution", async () => {
    for (const target of ["localhost:8080", "169.254.169.254:80", "192.168.1.1:80", "10.255.255.1:443"]) {
      assert.match(await node(CONNECT, target), /^HTTP\/1\.1 403/, target);
    }
    const log = await docker(["logs", slot.proxy.name], { timeoutMs: 120_000 });
    assert.match(log, /DENY localhost:8080 resolves to non-public/);
    assert.match(log, /DENY 169\.254\.169\.254:80 resolves to non-public/);
    assert.ok(!/ALLOW (localhost|169\.254|192\.168|10\.)/.test(log));
  });

  test("ignoring the proxy variables gets nothing out: direct connects, DNS and other networks all fail", async () => {
    for (const [h, p] of [["1.1.1.1", "443"], ["8.8.8.8", "53"], ["104.16.0.1", "443"]] as const) {
      assert.doesNotMatch(await node(DIRECT, h, p), /connected/, `${h}:${p}`);
    }
    const dns = await node(`require("node:dns").lookup("registry.npmjs.org", (e, a) => console.log(e ? "dnsfail " + e.code : "resolved " + a))`);
    assert.match(dns, /dnsfail/);
    const routes = (await execInContainer(slot.runner, { args: ["sh", "-c", "cat /proc/net/route"] })).stdout.toString().trim().split("\n").slice(1);
    assert.ok(routes.every((l) => l.split("\t")[1] !== "00000000"), "no default route");
    const nets = JSON.parse(await docker(["inspect", "--format", "{{json .NetworkSettings.Networks}}", slot.runner.name], { timeoutMs: 120_000 })) as Record<string, unknown>;
    assert.deepEqual(Object.keys(nets), [slot.network], "the runner has exactly one network, the internal one");
  });

  test("the host machine is not reachable from the runner: the engine's own listener on 0.0.0.0, via the gateway addresses", async () => {
    const server = net.createServer((s) => { s.on("error", () => {}); s.end("hi"); });
    await new Promise<void>((r) => server.listen(0, "0.0.0.0", r));
    const port = String((server.address() as net.AddressInfo).port);
    try {
      const gw = async (network: string): Promise<string[]> =>
        (await docker(["network", "inspect", "--format", "{{range .IPAM.Config}}{{.Gateway}} {{end}}", network], { timeoutMs: 120_000 })).split(" ").filter((a) => net.isIP(a) !== 0);
      const targets = [...(await gw(slot.network)), ...(await gw("bridge")), ...(await gw(slot.egressNetwork)), "host.docker.internal"];
      // Where the bridge address would be if Docker assigned one (first address of the subnet), and the
      // check that no interface of this machine holds an address in the slot network.
      const subnet = (await docker(["network", "inspect", "--format", "{{range .IPAM.Config}}{{.Subnet}} {{end}}", slot.network], { timeoutMs: 120_000 })).split(" ").find((x) => x.includes("/")) ?? "";
      if (subnet) {
        const first = subnet.split("/")[0]!.replace(/\.0$/, ".1");
        targets.push(first);
        const [base, bits] = subnet.split("/") as [string, string];
        const inSlot = new net.BlockList();
        inSlot.addSubnet(base, Number(bits), "ipv4");
        const mine = Object.values(os.networkInterfaces()).flat().map((i) => i?.address ?? "");
        // Linux only. On macOS (OrbStack) the host reports an address inside this subnet that is not a
        // container-reachable interface (cause not investigated); there the connects below are the check.
        if (process.platform === "linux") assert.deepEqual(mine.filter((a) => net.isIPv4(a) && inSlot.check(a, "ipv4")), [], "the host holds no address inside the slot network");
      }
      assert.ok(targets.length >= 2, `gateways: ${targets}`);
      // Control, asserted: a container on the plain bridge DOES reach this very listener, by the bridge
      // gateway or by host.docker.internal (host-gateway). Without it "the runner cannot connect" proves nothing.
      const ctl = JSON.parse(await docker(["run", "--rm", "--label", `kiln.test=${t.id}`, "--network", "bridge", "--add-host", "host.docker.internal:host-gateway",
        "--entrypoint", "node", t.image, "-e", CONTROL, (await gw("bridge"))[0] ?? "", port], { timeoutMs: 120_000 })) as Record<string, string>;
      console.log(`control (plain bridge container): ${JSON.stringify(ctl)}`);
      const reached = Object.entries(ctl).filter(([, v]) => v === "connected").map(([k]) => k);
      assert.ok(reached.length > 0, `control: a plain bridge container must reach the listener (${JSON.stringify(ctl)})`);
      const results: string[] = [];
      for (const host of [...new Set([...targets, ...reached])]) results.push(`${host} -> ${await node(DIRECT, host, port)}`);
      console.log(`runner to host listener: ${results.join("; ")}`);
      assert.deepEqual(results.filter((r) => r.endsWith("connected")), [], "the runner must not reach the host, also not at the addresses the control reached");
    } finally { server.close(); }
  });

  test("NO_PROXY: a client that follows the proxy variables reaches a sibling container by alias directly, and still cannot reach a host outside the allowlist", async () => {
    const env = (await execInContainer(slot.runner, { args: ["env"] })).stdout.toString();
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) assert.match(env, new RegExp(`^${name}=http://proxy:3128$`, "m"));
    for (const name of ["NO_PROXY", "no_proxy"]) assert.match(env, new RegExp(`^${name}=localhost,127\\.0\\.0\\.1,app$`, "m"));
    const app = await createContainer({
      name: `kiln.${slot.key}.app`, image: t.image, labels: { ...slot.labels, "kiln.role": "app" }, network: slot.network, networkAlias: "app",
      command: ["node", "-e", "require('node:http').createServer((q, r) => r.end('app-says-hi')).listen(8080)"], user: "10001",
    });
    await startContainer(app);
    // Node 24 follows the proxy variables only with NODE_USE_ENV_PROXY=1 (what Claude Code and Codex style clients do).
    const get = `fetch(process.argv[1]).then(async (r) => console.log(r.status + " " + (await r.text()).slice(0, 40)), (e) => console.log("ERR " + (e.cause?.code ?? e.message)))`;
    let ok = "";
    for (let i = 0; i < 20 && !ok.includes("app-says-hi"); i++) {
      ok = (await execInContainer(slot.runner, { args: ["node", "-e", get, "http://app:8080/"], env: { NODE_USE_ENV_PROXY: "1" } })).stdout.toString();
      if (!ok.includes("app-says-hi")) await new Promise((r) => setTimeout(r, 300));
    }
    assert.match(ok, /^200 app-says-hi/, "the sibling is reached by its alias, not through the proxy");
    const out = (await execInContainer(slot.runner, { args: ["node", "-e", get, "http://example.org/"], env: { NODE_USE_ENV_PROXY: "1" } })).stdout.toString();
    assert.doesNotMatch(out, /^200 /, `a host outside the allowlist is not reachable: ${out}`);
    const log = await docker(["logs", slot.proxy.name], { timeoutMs: 120_000 });
    assert.ok(!log.includes("app:8080"), "the request for the app never went to the proxy");
  });

  test("a second kind of container can join the slot network with other mounts and is removed with the slot", async () => {
    const other = await createContainer({
      name: `${slot.key}.eval`.replace(/^/, "kiln."), image: t.image, labels: { ...slot.labels, "kiln.role": "eval" }, network: slot.network,
      mounts: [{ type: "volume", source: `${slot.workVolume}`, target: "/other" }], command: ["sleep", "infinity"], user: "10001",
    });
    await startContainer(other);
    assert.equal((await execInContainer(other, { args: ["sh", "-c", "ls /mirror.git 2>&1; ls /other"] })).stdout.toString().includes("No such file"), true);
    await destroySlot(project, slot.slotId);
    assert.deepEqual(await leftovers(t.id), []);
  });
});
