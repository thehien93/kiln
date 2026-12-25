import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeRedactor } from "../adapters/agent/index.ts";
import { listEngineEvents, Store } from "../store/index.ts";
import { makeReporter } from "./report.ts";

// Built from pieces: the repo's own secret scan must not see a key-shaped literal.
const KEY = ["sk", "ant", "api03"].join("-") + "-" + "SECRET".repeat(3) + "0123456789";

test("a failure that carries a key reaches neither the engine event nor the line for a person, and control characters are gone", () => {
  const store = Store.open(join(mkdtempSync(join(tmpdir(), "kiln-rep-")), "k.sqlite"), { clock: () => new Date() });
  const lines: string[] = [];
  const rep = makeReporter({ store, project: "p", redact: makeRedactor({ ANTHROPIC_API_KEY: KEY }), line: (s) => lines.push(s) });
  rep.error("worker.failed", new Error(`request failed with key ${KEY}\u001b[31m\nforged line`), "p#1");
  const stored = listEngineEvents(store, "p").events[0]!;
  for (const text of [stored.text, lines.join("")]) {
    assert.ok(!text.includes(KEY) && !text.includes("SECRETSECRET"), text);
    assert.ok(!text.includes("\u001b"));
  }
  assert.equal(stored.taskId, "p#1");
  assert.equal(lines.length, 1, "one line, however many lines the message had");
  store.close();
});

test("a failing record is shown on the line and does not throw", () => {
  const store = Store.open(join(mkdtempSync(join(tmpdir(), "kiln-rep-")), "k.sqlite"), { clock: () => new Date() });
  const lines: string[] = [];
  const rep = makeReporter({ store, project: "p", redact: (t) => t, line: (s) => lines.push(s) });
  store.close();
  assert.doesNotThrow(() => rep.error("tick.failed", new Error("boom")));
  assert.match(lines.join(""), /could not record the engine event tick\.failed/);
  assert.match(lines.join(""), /tick\.failed: Error: boom/);
});

// W: the list of what the composition may use is held here; a file that is added is checked too.
const dir = fileURLToPath(new URL(".", import.meta.url));
/** Files that only tests load: a child process for the process tests, the fake GitHub and the testkit. */
const TEST_ONLY = new Set(["start-child.ts", "process-kit.ts", "fake-net.ts", "hold-lock-child.ts", "testkit.ts"]);
const production = [...readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !TEST_ONLY.has(f)).map((f) => join(dir, f)), join(dir, "..", "cli", "start.ts")];

test("the composition never spreads or reads process.env, and never reserves a run by hand (only reserveWithBudget does)", () => {
  assert.ok(production.length >= 7, "the file list is not empty");
  for (const f of production) {
    const code = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.ok(!/process\.env/.test(code), `${f} reads process.env`);
    assert.ok(!new RegExp("reserve" + "Run(Gated)?\\b").test(code), `${f} reserves a run without the budget gate`);
    assert.ok(!/\bspawn\(|execSync|child_process/.test(code), `${f} starts a process`);
  }
});
