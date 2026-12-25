import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assertSafeArgv } from "../adapters/agent/index.ts";
import { readSchema } from "../contract/index.ts";
import { KIT_DIR } from "../guardrails/index.ts";
import { EvaluateFailure } from "./errors.ts";

/** Where the engine writes the evaluator's files inside the eval container (HOME is a tmpfs, rebuilt for every run). */
export const EVAL_HOME = "/home/kiln";
/**
 * The name of the graded app on the slot network, as the evaluator's browser sees it. It is NOT the `app` alias of
 * workspace/ports.ts: `app` is the top-level domain `.app`, which Chromium has on its HSTS preload list, so
 * `http://app:8080/` is upgraded to https and fails with ERR_SSL_PROTOCOL_ERROR (reproduced with the pinned
 * Chromium, mcp.docker.test.ts). The app container carries this alias as well.
 */
export const EVAL_APP_ALIAS = "kiln-app";
export const EVAL_CHECKOUT = "/work";
export const EVAL_FILES = {
  settings: `${EVAL_HOME}/kiln/evaluator.json`,
  mcp: `${EVAL_HOME}/kiln/evaluator-mcp.json`,
  playwright: `${EVAL_HOME}/kiln/playwright.json`,
  key: `${EVAL_HOME}/.kiln-api-key`,
} as const;

type ToolRule = { allow: boolean; reason: string };
export type EvaluatorTools = {
  server: string;
  builtin: string[];
  tools: Record<string, ToolRule>;
  launch: { args: string[]; deadProxy: string; hostResolverAllow: string[] };
  mcpWorkdir: string;
  serverFlags: string[];
};
type StaticSettings = { permissions: { defaultMode: string; allow: string[]; deny: string[] }; [k: string]: unknown };

export type EvaluatorKit = { tools: EvaluatorTools; settings: StaticSettings };

/** Reads kit/settings/evaluator.json and evaluator-tools.json (a guardrail path: read from the engine's own kit, not from the PR). */
export function loadEvaluatorKit(kitDir: string = KIT_DIR): EvaluatorKit {
  const read = (f: string): unknown => JSON.parse(readFileSync(join(kitDir, "settings", f), "utf8"));
  return { tools: read("evaluator-tools.json") as EvaluatorTools, settings: read("evaluator.json") as StaticSettings };
}

const ORIGIN = /^http:\/\/[a-z][a-z0-9-]{0,62}:[1-9][0-9]{0,4}$/;

/** The exact origin the browser may open: `http://<alias>:<port>`. Anything else is refused before a container exists. */
export function assertAppOrigin(origin: string): string {
  const port = Number(origin.slice(origin.lastIndexOf(":") + 1));
  if (!ORIGIN.test(origin) || port > 65535) throw new EvaluateFailure("checkout_failed", `app origin is not http://<alias>:<port>: ${JSON.stringify(origin.slice(0, 80))}`);
  return origin;
}

export const mcpName = (server: string, tool: string): string => `mcp__${server}__${tool}`;

/** What the CLI may use, by name. The MCP part is an allowlist: a tool that the kit does not name is refused. */
export function toolLists(kit: EvaluatorKit): { allow: string[]; deny: string[]; mcpAllow: string[] } {
  const entries = Object.entries(kit.tools.tools);
  const mcpAllow = entries.filter(([, r]) => r.allow).map(([t]) => mcpName(kit.tools.server, t));
  const mcpDeny = entries.filter(([, r]) => !r.allow).map(([t]) => mcpName(kit.tools.server, t));
  return { allow: [...kit.settings.permissions.allow, ...mcpAllow], deny: [...kit.settings.permissions.deny, ...mcpDeny], mcpAllow };
}

/** The `--settings` file: the static kit settings with the MCP lists merged in. */
export function renderSettings(kit: EvaluatorKit): string {
  const { allow, deny } = toolLists(kit);
  return `${JSON.stringify({ ...kit.settings, permissions: { ...kit.settings.permissions, allow, deny } }, null, 2)}\n`;
}

/** The Playwright MCP `--config` file. The browser can resolve and reach only `app`, and may request only `origin`. */
export function renderPlaywrightConfig(kit: EvaluatorKit, origin: string): string {
  assertAppOrigin(origin);
  const host = new URL(origin).hostname;
  const l = kit.tools.launch;
  const hosts = [host, ...l.hostResolverAllow.filter((h) => h !== host)];
  const rules = `MAP * ~NOTFOUND , ${hosts.map((h) => `EXCLUDE ${h}`).join(" , ")}`;
  return `${JSON.stringify({
    browser: {
      browserName: "chromium", isolated: true,
      launchOptions: { headless: true, args: [...l.args, `--host-resolver-rules=${rules}`], proxy: { server: l.deadProxy, bypass: hosts.join(",") } },
    },
    network: { allowedOrigins: [origin] },
    webmcp: false,
  }, null, 2)}\n`;
}

/** The `--mcp-config` file: the server runs behind kiln-mcp-guard, with only the allowlist visible and callable. */
export function renderMcpConfig(kit: EvaluatorKit, origin: string): string {
  assertAppOrigin(origin);
  const t = kit.tools;
  const allow = Object.entries(t.tools).filter(([, r]) => r.allow).map(([n]) => n).join(",");
  const server = { command: "node", args: ["/opt/kiln/kiln-mcp-guard.mjs", "--allow", allow, "--origin", origin, "--cwd", t.mcpWorkdir, "--", "playwright-mcp", "--config", EVAL_FILES.playwright, ...t.serverFlags] };
  return `${JSON.stringify({ mcpServers: { [t.server]: server } }, null, 2)}\n`;
}

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,127}$/;

export type ArgvInput = {
  kit: EvaluatorKit; model: string; budgetUsd: number; systemPrompt: string; binary?: string;
  /** The JSON schema of the answer. Default: the verdict schema. */
  schema?: unknown;
  /** No browser tool at all: the allow list is the built-in read tools only (the contract review has no app). */
  noBrowser?: boolean;
};

/**
 * The evaluator CLI's argv (flags checked against `claude --help` of 2.1.335, the version of the runner and eval
 * images). `--bare` and `--setting-sources user` load nothing from the checkout; `--tools` limits the built-in
 * tools to read and search, so there is no Bash, Edit or Write to deny; `--strict-mcp-config` takes the MCP
 * servers only from our file. The brief is on stdin, never in the argv.
 */
export function buildEvaluatorArgv(i: ArgvInput): string[] {
  if (!MODEL.test(i.model)) throw new EvaluateFailure("evaluator_model_unknown", "model has an unexpected shape");
  if (!Number.isFinite(i.budgetUsd) || i.budgetUsd < 0.0001) throw new EvaluateFailure("model_config", "budgetUsd must be at least 0.0001");
  const lists = toolLists(i.kit);
  const allow = i.noBrowser === true ? [...i.kit.settings.permissions.allow] : lists.allow;
  const deny = i.noBrowser === true ? [...i.kit.settings.permissions.deny, ...Object.keys(i.kit.tools.tools).map((t) => mcpName(i.kit.tools.server, t))] : lists.deny;
  const argv = [
    i.binary ?? "claude", "-p", "--bare", "--output-format", "stream-json", "--verbose",
    "--permission-mode", "dontAsk", "--setting-sources", "user", "--strict-mcp-config", "--mcp-config", EVAL_FILES.mcp,
    "--settings", EVAL_FILES.settings, "--tools", i.kit.tools.builtin.join(","), `--allowedTools=${allow.join(",")}`, `--disallowedTools=${deny.join(",")}`,
    "--disable-slash-commands", "--no-session-persistence", "--max-budget-usd", i.budgetUsd.toFixed(4), "--model", i.model,
    `--json-schema=${JSON.stringify(i.schema ?? readSchema("verdict"))}`, `--append-system-prompt=${i.systemPrompt}`,
  ];
  assertSafeArgv(argv);
  return argv;
}

/** The files of a run without an app: no MCP server, so no browser exists; settings are the kit's static ones with the browser tools denied. */
export function renderNoBrowserFiles(kit: EvaluatorKit): { settings: string; mcp: string; playwright: string } {
  const deny = [...kit.settings.permissions.deny, ...Object.keys(kit.tools.tools).map((t) => mcpName(kit.tools.server, t))];
  const settings = { ...kit.settings, permissions: { ...kit.settings.permissions, deny } };
  return { settings: `${JSON.stringify(settings, null, 2)}\n`, mcp: `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`, playwright: "{}\n" };
}
