import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { execInContainer } from "../workspace/index.ts";
import type { ContainerHandle } from "../workspace/index.ts";
import { EVAL_APP_ALIAS, loadEvaluatorKit, renderMcpConfig, renderPlaywrightConfig } from "./config.ts";
import type { EvaluatorKit } from "./config.ts";
import { putFile, setupEvalFixture } from "./docker-fixture.ts";
import type { EvalFixture } from "./docker-fixture.ts";
import { McpClient } from "./mcp-client.ts";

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
  await new Promise((r) => setTimeout(r, 1500));
}, { timeout: 25 * 60_000 });

after(async () => { await fx.cleanup(); }, { timeout: 5 * 60_000 });

const leaked = (text: string): boolean => /Page (Title: (OTHER|LEAKED)|URL: (http:\/\/other|data:|file:|view-source:|chrome:))/.test(text) || text.includes("FETCHED:OTHER");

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
