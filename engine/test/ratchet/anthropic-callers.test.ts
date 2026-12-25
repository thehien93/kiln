import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

// Ratchet (#167): the engine's own HTTPS call to the model API lives in one file, engine/src/intake/anthropic.ts, which
// refuses to send without the reservation of the budget gate. Any other file that names the endpoint, the API key header
// or the version header is a second way to spend money or to send the key. The allow-list below is the whole list of files
// that may name them (a list of what is allowed, lesson W): it only shrinks.
const ROOT = new URL("../../../", import.meta.url).pathname;
// The two .mjs files are mock SERVERS of the agent-CLI tests (they answer the path, they never send a key anywhere).
const ALLOWED: readonly string[] = [
  "engine/src/intake/anthropic.ts", "engine/src/intake/anthropic.test.ts", "engine/src/intake/driver.test.ts",
  "engine/src/adapters/agent/fixtures/capture/claude-mock.mjs", "engine/src/evaluate/fixtures/mock-api.mjs",
  // Re-exports the factory for `kiln start` (#155); it names it and sends nothing.
  "engine/src/intake/index.ts",
];
const SELF = "engine/test/ratchet/anthropic-callers.test.ts";

const decode = (t: string): string => t.replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})/g, (m, a: string | undefined, b: string | undefined) => {
  const cp = parseInt((a ?? b) as string, 16);
  return cp > 0x10ffff ? m : String.fromCodePoint(cp);
});
// The path, the constant, the key header, the version header and the factory, in any case and with any `\u` escape. The host is not here: other modules list it as an allowed network name.
const NAMES = /\/v1\/messages|ANTHROPIC_ENDPOINT|x-api-key|anthropic-version|createAnthropicReadiness/i;
export const names = (text: string): boolean => NAMES.test(decode(text));

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.(ts|mjs|js)$/.test(e.name) ? [p] : [];
  });
}
const files = sources(join(ROOT, "engine")).map((p) => relative(ROOT, p)).filter((r) => r !== SELF);
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

export function offenders(list: readonly string[], text: (rel: string) => string = read): string[] {
  return list.filter((rel) => !ALLOWED.includes(rel) && names(text(rel)));
}

test("only the intake model client names the API path, the key header or the version header", () => {
  // The factory is also used by `kiln start` (#155) through `readinessFromConfig`; it must be added here by name when it does.
  const extra = offenders(files);
  assert.deepEqual(extra, [], "call the model only through engine/src/intake/anthropic.ts");
});

test("every file on the allow-list still names them (the list may only shrink)", () => {
  for (const rel of ALLOWED) assert.ok(names(read(rel)), `${rel} no longer does: remove it from ALLOWED`);
});

test("a planted caller is reported for each spelling, a lookalike is not", () => {
  const planted: Readonly<Record<string, string>> = {
    "engine/src/run/a.ts": "fetch('https://api.anthropic.com/v1/messages')",
    "engine/src/run/b.ts": "h['X-Api-Key'] = k",
    "engine/src/run/c.ts": "h['anthropic-version'] = '1'",
    "engine/src/run/d.ts": "fetch('https://h/v1/mess\\u0061ges')",
    "engine/src/run/e.ts": "import { ANTHROPIC_ENDPOINT } from '../intake/anthropic.ts'",
    "engine/src/intake/anthropic.ts": "const u = 'https://api.anthropic.com/v1/messages'",
    "engine/src/run/ok.ts": "const anthropicLike = 'api.example.com'",
  };
  assert.deepEqual(offenders(Object.keys(planted), (r) => planted[r]!), ["engine/src/run/a.ts", "engine/src/run/b.ts", "engine/src/run/c.ts", "engine/src/run/d.ts", "engine/src/run/e.ts"]);
});
