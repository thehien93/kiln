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
