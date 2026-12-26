import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { COMMAND_EFFECT } from "../../src/cli/command-kinds.ts";
import { INTERVENTION_KINDS } from "../../src/store/intervention.ts";

// Ratchet (#201): an act of a person that counts in the metrics is written by ONE module (`store/intervention.ts`), so its kind is
// checked and a transition's intervention is in the transaction of the effect; and every command of a person says what it does to the
// metrics (`cli/command-kinds.ts`). Test files are not scanned.
const ROOT = new URL("../../../", import.meta.url).pathname;
/** The writer, the builder of the breaker reset (it goes through the writer's `interventionPayload`), and the metrics reader, whose type names the event. */
const WRITER_FILES = ["engine/src/store/intervention.ts", "engine/src/recovery/breaker.ts", "engine/src/metrics/events.ts"];
const WRITES = /INSERT INTO events[^;]*human\.intervention|type: ["']human\.intervention["']/;
const COMMAND = /\bcmd === "([a-z-]+)"/g;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}
/** Files, other than the writer, that write a `human.intervention` event by hand. */
export function handWriters(files: readonly string[], text: (rel: string) => string): string[] {
  return files.filter((rel) => !WRITER_FILES.includes(rel) && WRITES.test(text(rel)));
}
/** The commands a dispatcher names. */
export function commandsOf(text: string): string[] {
  return [...text.matchAll(COMMAND)].map((m) => m[1]!);
}

test("no module but the intervention writer writes a human.intervention event", () => {
  const files = sources(join(ROOT, "engine/src")).map((p) => relative(ROOT, p));
  assert.deepEqual(handWriters(files, (rel) => readFileSync(join(ROOT, rel), "utf8")), []);
});

test("the detector sees a hand-written intervention", () => {
  assert.deepEqual(handWriters(["a.ts", "engine/src/store/intervention.ts"], () => `db.prepare("INSERT INTO events (task_id, type) VALUES (?, 'human.intervention')")`), ["a.ts"]);
  assert.deepEqual(handWriters(["a.ts"], () => `store.appendEvent({ taskId, type: "human.intervention", payload })`), ["a.ts"]);
  assert.deepEqual(handWriters(["a.ts"], () => "no event here"), []);
});

test("every command of the CLI says what it does to the metrics, and no entry is stale", () => {
  const named = [...new Set(commandsOf(readFileSync(join(ROOT, "engine/src/cli/commands.ts"), "utf8")))].sort();
  assert.deepEqual(named, Object.keys(COMMAND_EFFECT).sort());
  for (const [name, e] of Object.entries(COMMAND_EFFECT)) {
    if ("kind" in e) assert.ok((INTERVENTION_KINDS as readonly string[]).includes(e.kind), `${name}: ${e.kind}`);
    else assert.ok(e.none.length > 10, `${name} must say why it is no intervention`);
  }
});

test("the detector of commands sees a new one", () => {
  assert.deepEqual(commandsOf(`if (cmd === "run") x; if (cmd === "pause" || cmd === "resume") y; if (cmd === "abandon-task") z;`), ["run", "pause", "resume", "abandon-task"]);
});

// Kinds whose producer does not exist yet. Each one names the issue that adds it. The test below fails as soon as a producer of a listed kind
// appears in the sources, so whoever adds it must take the kind off this list and write the test that goes through `runCli` or `kiln start`.
const WAITING: Readonly<Record<string, string>> = Object.freeze({ resume: "#210", abandon: "#210", changes_requested: "#204" });
/** The event of the state table each waiting kind is written for. */
const EVENT_OF: Readonly<Record<string, string>> = Object.freeze({ resume: "resume", abandon: "abandon", changes_requested: "changes-requested" });

/** The sources, outside the state table, that name the event as the one to apply: the producers of a kind. */
export function producersOf(event: string, files: readonly string[], text: (rel: string) => string): string[] {
  const named = new RegExp(`(?:\\b(?:name|event)\\s*:\\s*|\\b(?:step|decide|applyEvent)\\([^)]*)["']${event}["']`);
  return files.filter((rel) => !rel.startsWith("engine/src/state/") && rel !== "engine/src/store/intervention.ts" && named.test(text(rel)));
}
/** The kinds with a test that goes through the real CLI (`runCli`) or the real process (`kiln start`): a `test(` block that names the kind, in a file that runs one of them. */
export function kindsThroughTheRealPath(tests: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const t of tests) {
    if (!/\brunCli\(|from "\.\/process-kit\.ts"/.test(t)) continue;
    for (const block of t.split(/^test\(/m).slice(1)) {
      for (const k of INTERVENTION_KINDS) if (block.includes(`"${k}"`)) out.add(k);
    }
  }
  return out;
}

test("a kind that waits for its producer has none yet; the day one exists the list must change", () => {
  const files = sources(join(ROOT, "engine/src")).map((p) => relative(ROOT, p));
  for (const [kind, issue] of Object.entries(WAITING)) {
    assert.ok((INTERVENTION_KINDS as readonly string[]).includes(kind), `${kind} is a kind`);
    assert.deepEqual(producersOf(EVENT_OF[kind]!, files, (rel) => readFileSync(join(ROOT, rel), "utf8")), [], `${kind} (waits for ${issue}) has a producer now: take it off WAITING and test it through runCli or kiln start`);
  }
});

test("every kind that is not waiting has a test through runCli or kiln start", () => {
  const tests = testFiles(join(ROOT, "engine/src")).map((p) => readFileSync(p, "utf8"));
  const real = kindsThroughTheRealPath(tests);
  for (const k of INTERVENTION_KINDS) {
    if (Object.hasOwn(WAITING, k)) continue;
    assert.ok(real.has(k), `${k} has no test that goes through runCli or kiln start`);
  }
});

test("the detectors see a producer and a real-path test, and miss a stray word", () => {
  assert.deepEqual(producersOf("resume", ["a.ts"], () => `step(store, id, "resume")`), ["a.ts"]);
  assert.deepEqual(producersOf("abandon", ["a.ts"], () => `decide(view, { name: "abandon" }, ctx)`), ["a.ts"]);
  assert.deepEqual(producersOf("resume", ["engine/src/state/t.ts", "b.ts"], () => `if (cmd === "resume") return; // "resume"`), []);
  assert.deepEqual([...kindsThroughTheRealPath([`await runCli(a);\ntest("a", async () => { assert.deepEqual(x, ["resume"]); });`])], ["resume"]);
  assert.deepEqual([...kindsThroughTheRealPath([`test("c", () => { drive(s); assert.equal(k, "abandon"); });`])], [], "a file that runs neither the CLI nor the process");
});

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : testFiles(p);
    return /\.test\.ts$/.test(e.name) ? [p] : [];
  });
}
