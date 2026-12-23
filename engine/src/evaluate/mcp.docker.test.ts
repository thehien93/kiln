import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { execInContainer } from "../workspace/index.ts";
import type { ContainerHandle } from "../workspace/index.ts";
import { EVAL_APP_ALIAS, loadEvaluatorKit, renderMcpConfig, renderPlaywrightConfig } from "./config.ts";
import type { EvaluatorKit } from "./config.ts";
import { putFile, setupEvalFixture } from "./docker-fixture.ts";
import type { EvalFixture } from "./docker-fixture.ts";
import { McpClient } from "./mcp-client.ts";
import { waitServed } from "./wait-served.ts";

const ORIGIN = "http://kiln-app:8080";
const PW = "/home/kiln/kiln/playwright.json";
const kit: EvaluatorKit = loadEvaluatorKit();

let fx: EvalFixture;
let ev: ContainerHandle;

type Cfg = { browser: { launchOptions: { args: string[]; proxy?: unknown } }; network?: unknown; webmcp?: boolean };
type Layers = { deadProxy: boolean; hostRules: boolean; origins: boolean; guard: boolean };
const ALL: Layers = { deadProxy: true, hostRules: true, origins: true, guard: true };
const NONE: Layers = { deadProxy: false, hostRules: false, origins: false, guard: false };

/** The production config with some layers removed, so that each layer can be tested alone. */
async function session(layers: Layers): Promise<McpClient> {
  const cfg = JSON.parse(renderPlaywrightConfig(kit, ORIGIN)) as Cfg;
  if (!layers.deadProxy) delete cfg.browser.launchOptions.proxy;
  if (!layers.hostRules) cfg.browser.launchOptions.args = cfg.browser.launchOptions.args.filter((a) => !a.startsWith("--host-resolver-rules"));
  if (!layers.origins) delete cfg.network;
  await putFile(ev, PW, JSON.stringify(cfg));
  const server = (JSON.parse(renderMcpConfig(kit, ORIGIN)) as { mcpServers: Record<string, { command: string; args: string[] }> }).mcpServers[kit.tools.server]!;
  const cmd = layers.guard ? [server.command, ...server.args] : server.args.slice(server.args.indexOf("--") + 1);
  const c = new McpClient("docker", ["exec", "-i", ev.name, ...cmd]);
  await c.start();
  return c;
}

before(async () => {
  fx = await setupEvalFixture();
  await fx.start("app", { alias: "kiln-app", fx: true, command: ["node", "/fx/app-server.mjs"] });
  await fx.start("other", { alias: "other", fx: true, command: ["node", "/fx/other-server.mjs"] });
  ev = await fx.start("ev");
  // Wait for the condition (both fixture servers answer from the ev container), not for a time. The bound is only a stop for a broken fixture.
  await waitServed(ev.name, ["http://kiln-app:8080/", "http://other:8081/"]);
}, { timeout: 25 * 60_000 });

after(async () => { await fx.cleanup(); }, { timeout: 5 * 60_000 });

const leaked = (text: string): boolean => /Page (Title: (OTHER|LEAKED)|URL: (http:\/\/other|data:|file:|view-source:|chrome:))/.test(text) || text.includes("FETCHED:OTHER");

// A server that answers every method with a success: only the guard can make these methods fail. The real server
// refuses unknown methods itself, so a test against it cannot tell a guard that filters from one that does not.
const STUB = `
const { createInterface } = require("node:readline");
// The numeric id is far above any id the client uses (1, 2, 3...), so the stub never mistakes a request of the client for an answer.
const replies = {};
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.id === "srv1" || m.id === 900001) { replies[String(m.id)] = m; return; }
  if (m.id === undefined) return;
  if (m.method === "initialize") { send({ id: m.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stub", version: "0" } } }); send({ id: "srv1", method: "sampling/createMessage", params: {} }); send({ id: 900001, method: "roots/list" }); send({ method: "notifications/stub-hello" }); return; }
  if (m.method === "tools/list") { send({ id: m.id, result: { tools: [{ name: "t", inputSchema: {} }] } }); return; }
  if (m.method === "tools/call") { send({ id: m.id, result: { content: [{ type: "text", text: JSON.stringify(replies) }] } }); return; }
  send({ id: m.id, result: { stub: "answered " + m.method } });
});
`;
const STUB_PATH = "/home/kiln/stub-mcp.cjs";
const GUARD = ["node", "/opt/kiln/kiln-mcp-guard.mjs", "--allow", "t", "--origin", ORIGIN, "--cwd", "/tmp", "--", "node", STUB_PATH];

async function stub(guarded: boolean): Promise<McpClient> {
  await putFile(ev, STUB_PATH, STUB);
  const c = new McpClient("docker", ["exec", "-i", ev.name, ...(guarded ? GUARD : ["node", STUB_PATH])]);
  await c.start();
  return c;
}

describe("the tool allowlist, against the real @playwright/mcp", () => {
  test("every tool the server offers has a decision in the kit, and only the allowed ones get through the guard", async () => {
    const raw = await session({ ...ALL, guard: false });
    const offered = (await raw.tools()).map((t) => t.name).sort();
    raw.close();
    const decided = Object.keys(kit.tools.tools).sort();
    assert.ok(offered.length >= 20, "the server offers its tools");
    assert.deepEqual(offered.filter((n) => !decided.includes(n)), [], "a tool without a decision: decide it in evaluator-tools.json");
    assert.deepEqual(decided.filter((n) => !offered.includes(n)), [], "a decision for a tool the server no longer offers");
    const guarded = await session(ALL);
    const seen = (await guarded.tools()).map((t) => t.name).sort();
    guarded.close();
    assert.deepEqual(seen, Object.entries(kit.tools.tools).filter(([, r]) => r.allow).map(([n]) => n).sort());
  });

  test("M8: only initialize, ping, notifications, tools/list and tools/call reach the server; every other method is refused", async () => {
    const c = await session(ALL);
    try {
      for (const method of ["resources/list", "resources/read", "prompts/list", "prompts/get", "completion/complete", "logging/setLevel", "sampling/createMessage", "roots/list", "tasks/list", "x/anything", "tools/list_changed"]) {
        const r = await c.request(method, {});
        assert.equal(r.error?.code, -32601, method);
      }
      assert.ok((await c.tools()).length > 10, "control: tools/list still works");
      assert.equal((await c.request("ping", {})).error, undefined, "ping is forwarded");
    } finally {
      c.close();
    }
  });

  test("B-new-2: the method filter, against a server that would answer anything: only the five methods reach it", async () => {
    const methods = ["resources/list", "resources/read", "resources/subscribe", "prompts/list", "prompts/get", "completion/complete", "logging/setLevel", "sampling/createMessage", "roots/list", "elicitation/create", "tasks/list", "x/anything", "notifications/initialized", "notifications/cancelled", "notifications/anything"];
    const open = await stub(false);
    try {
      for (const m of methods) assert.equal((await open.request(m, {})).result?.["stub"], `answered ${m}`, `control: the server itself answers ${m}`);
    } finally {
      open.close();
    }
    const c = await stub(true);
    try {
      for (const m of methods) {
        const r = await c.request(m, {});
        assert.equal(r.error?.code, -32601, `${m} is refused by the guard`);
        assert.equal(r.result, undefined, m);
      }
      assert.equal((await c.request("ping", {})).result?.["stub"], "answered ping", "ping reaches the server");
      assert.deepEqual((await c.tools()).map((t) => t.name), ["t"], "tools/list reaches the server and its list is passed on");
      assert.equal((await c.call("t")).isError, false);
    } finally {
      c.close();
    }
  });

  test("B-new-2: requests the server makes to its client (sampling and roots, string and numeric id) get an error from the guard and are never shown to the client; its notifications pass", async () => {
    const open = await stub(false);
    const c = await stub(true);
    try {
      await open.request("ping", {}); // the server wrote its requests before it answered this: the output is in order
      assert.ok(open.fromServer.some((x) => x.id === 900001 && x.method === "roots/list"), "control: without the guard the client sees the numeric request");
      assert.ok(open.fromServer.some((x) => x.method === "notifications/stub-hello"));
      const seen = JSON.parse((await c.call("t")).text) as Record<string, { id: string | number; error?: { code: number }; result?: unknown }>;
      for (const id of ["srv1", "900001"]) {
        assert.ok(seen[id], `the server got an answer to ${id}`);
        assert.equal(seen[id]!.result, undefined, id);
        assert.equal(typeof seen[id]!.error?.code, "number", id);
      }
      assert.equal(seen["900001"]!.id, 900001, "the numeric id comes back as a number");
      assert.deepEqual(c.fromServer.filter((x) => x.id !== undefined), [], "no request of the server reaches the client");
      assert.ok(c.fromServer.some((x) => x.method === "notifications/stub-hello"), "a notification of the server passes");
    } finally {
      open.close();
      c.close();
    }
  });

  test("the tool list of the real server is exactly its allowed tools, unchanged by the filter (names and schemas)", async () => {
    const raw = await session({ ...ALL, guard: false });
    const guarded = await session(ALL);
    try {
      const all = await raw.tools();
      const allowed = all.filter((t) => kit.tools.tools[t.name]?.allow === true);
      assert.ok(allowed.length > 0 && allowed.length < all.length);
      assert.deepEqual(await guarded.tools(), allowed);
    } finally {
      raw.close();
      guarded.close();
    }
  });

  test("a denied tool is refused by the guard and never reaches the server", async () => {
    const c = await session(ALL);
    try {
      for (const [name, rule] of Object.entries(kit.tools.tools)) {
        if (rule.allow) continue;
        const r = await c.call(name, { code: "async () => 1", function: "() => 1", paths: ["/etc/hostname"], filename: "x" });
        assert.equal(r.isError, true, name);
        assert.match(r.text, /is not allowed for the evaluator/, name);
      }
      assert.equal((await c.call("not_a_tool_of_the_kit")).isError, true);
    } finally {
      c.close();
    }
  });

  test("without the guard the server does run code: the guard is a real layer, and run_code is the reason it exists", async () => {
    const c = await session({ ...ALL, guard: false });
    try {
      const r = await c.call("browser_run_code_unsafe", { code: "async (page) => 6 * 7" });
      assert.equal(r.isError, false, r.text);
      assert.match(r.text, /42/, "the server ran the model's code");
    } finally {
      c.close();
    }
  });
});

describe("the browser reaches the app origin only", () => {
  const targets = ["http://other:8081/", "http://other:8081/x"];

  test("positive control: with the origin layers off, the other origin loads", async () => {
    const c = await session(NONE);
    try {
      const r = await c.call("browser_navigate", { url: targets[0] });
      assert.ok(leaked(r.text), `the control must reach the other origin, got: ${r.text.slice(0, 300)}`);
    } finally {
      c.close();
    }
  });

  test("the guard's origin rule alone refuses any url off the origin, chrome:// included, which the browser opens even with the network closed", async () => {
    const open = await session(NONE);
    try {
      assert.ok(leaked((await open.call("browser_navigate", { url: "chrome://version" })).text), "control: without the guard, chrome://version opens");
    } finally {
      open.close();
    }
    const c = await session({ ...NONE, guard: true });
    try {
      for (const url of ["chrome://version", "http://other:8081/", "file:///etc/hostname", "http://kiln-app:8080.other:8081/", "http://kiln-app:8081/", "https://kiln-app:8080/", "javascript:1", "", "//other:8081/"]) {
        const r = await c.call("browser_navigate", { url });
        assert.equal(r.isError, true, url);
        assert.match(r.text, /not on the app origin/, url);
      }
      assert.equal((await c.call("browser_tabs", { action: "new", url: "http://other:8081/" })).isError, true);
      assert.match((await c.call("browser_navigate", { url: `${ORIGIN}/` })).text, /Page Title: APP-HOME/);
    } finally {
      c.close();
    }
  });

  for (const layer of ["deadProxy", "hostRules", "origins"] as const) {
    test(`layer ${layer} alone blocks a direct navigation to another origin`, async () => {
      const c = await session({ ...NONE, [layer]: true });
      try {
        for (const url of targets) assert.ok(!leaked((await c.call("browser_navigate", { url })).text), `${layer}: ${url}`);
      } finally {
        c.close();
      }
    });
  }

  test("all layers: the app opens, and every other way out fails", async () => {
    const c = await session(ALL);
    try {
      const home = await c.call("browser_navigate", { url: `${ORIGIN}/` });
      assert.match(home.text, /Page Title: APP-HOME/);
      const ext = await c.call("browser_navigate", { url: `${ORIGIN}/ext` });
      assert.match(ext.text, /Page Title: (EXT|FETCH-BLOCKED)/);
      assert.ok(!leaked(ext.text) && !leaked((await c.call("browser_snapshot")).text), "no image or fetch from the other origin");
      for (const url of ["http://other:8081/", "file:///etc/hostname", "data:text/html,<title>LEAKED-DATA</title>", "view-source:http://kiln-app:8080/", "chrome://version", "http://10.0.0.1:8081/", "http://[::1]:8081/", `${ORIGIN}/redirect`]) {
        const r = await c.call("browser_navigate", { url });
        assert.ok(!leaked(r.text), `${url}: ${r.text.slice(0, 200)}`);
      }
      const tab = await c.call("browser_tabs", { action: "new", url: "http://other:8081/" });
      assert.ok(!leaked(tab.text), "a new tab with a url");
      await c.call("browser_navigate", { url: `${ORIGIN}/links` });
      const click = await c.call("browser_click", { element: "to other", target: "link" });
      assert.ok(!leaked(click.text), "a link to the other origin");
    } finally {
      c.close();
    }
  });

  test("a filename is resolved inside the MCP workspace in /tmp, never in the checkout directory", async () => {
    const c = await session(ALL);
    try {
      await c.call("browser_navigate", { url: `${ORIGIN}/` });
      const bad = await c.call("browser_take_screenshot", { filename: "../../work/escape.png" });
      const good = await c.call("browser_snapshot", { filename: "snap.md" });
      const found = (await execInContainer(ev, { args: ["sh", "-c", "ls /work /tmp/kiln-mcp 2>&1; find / -xdev -name escape.png -o -name snap.md 2>/dev/null"], timeoutMs: 30_000 })).stdout.toString();
      assert.ok(!found.includes("/work/escape.png"), `${bad.text} ${found}`);
      assert.ok(!/^\/work\/(escape|snap)/m.test(found), found);
      assert.ok(/kiln-mcp/.test(found) || good.isError, `${good.text} ${found}`);
    } finally {
      c.close();
    }
  });
});
