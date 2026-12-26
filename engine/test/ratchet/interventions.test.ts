import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { COMMAND_EFFECT } from "../../src/cli/command-kinds.ts";
import { DUTIES } from "../../src/reconciler/duties.ts";
import { INTERVENTION_KINDS, interventionPayload } from "../../src/store/intervention.ts";
import type { InterventionKind } from "../../src/store/intervention.ts";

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

// Every kind has ONE entry, typed so that a kind without one does not compile: either the test that proves it through the real path, or the
// issue that adds its producer. No search for producers: a kind is "waiting" only while no command and no duty names it (second test).
type Proof = { file: string; test: string } | { waiting: "#204" | "#210" };
export const PROOF: Readonly<Record<InterventionKind, Proof>> = {
  breaker_reset: { file: "engine/src/cli/interventions-report.test.ts", test: "`kiln breaker reset` is an intervention of kind breaker_reset on the first task, and the report counts it" },
  base_cursor_reset: { file: "engine/src/reconciler/base-source.test.ts", test: "a cursor that is not in the repository: the whole history is read while it fits, a person is told; over the cap the read is cut, the cursor stays, and the named command ends it" },
  reverts_cleared: { file: "engine/src/cli/reverts.test.ts", test: "1001 commits with one real sha each reach the cap; the claim waits; `kiln reverts clear` lifts it; the dependent is claimed next tick" },
  merged_by_person: { file: "engine/src/start/interventions-process.test.ts", test: "a merge by a person on GitHub: one intervention naming the person, and the report counts it" },
  new_version_after_claim: { file: "engine/src/start/interventions-process.test.ts", test: "a ticket a person edits after the first claim: the task ends, a new version starts, one intervention, once" },
  resume: { file: "engine/src/start/resume-process.test.ts", test: "a resume of a blocked task through kiln resume beside kiln start: one intervention of kind resume by the doer, once, and the report counts it" },
  abandon: { file: "engine/src/start/resume-process.test.ts", test: "an abandon of a blocked task through kiln abandon beside kiln start: one intervention of kind abandon by the doer, once" },
  changes_requested: { waiting: "#204" },
};

/** The text of the test with exactly this title (a `test(` at the start of a line), up to the next top-level statement; undefined when there is none. */
export function testNamed(text: string, title: string): { header: string; body: string } | undefined {
  for (const q of ['"', "`", "'"]) {
    const head = `\ntest(${q}${title}${q}`;
    const at = `\n${text}`.indexOf(head);
    if (at < 0) continue;
    const from = at;
    const rest = `\n${text}`.slice(from + 1);
    const end = rest.slice(1).search(/\n(?:test|describe|for|const|function|async function|export)\b/);
    const whole = end < 0 ? rest : rest.slice(0, end + 1);
    return { header: whole.split("\n", 1)[0]!, body: whole };
  }
  return undefined;
}
const SKIPPED = /\{[^}]*\b(?:skip|todo)\b|\b(?:t|ctx)\.(?:skip|todo)\(/;
const REAL_CALL = /\b(?:runCli|kiln|kilnAt|cli)\(|\bstart\(r\)/;
/** Why this proof does not hold, or undefined when it does. */
export function whyNot(kind: string, p: { file: string; test: string }, text: string): string | undefined {
  const t = testNamed(text, p.test);
  if (t === undefined) return `no test with exactly this title in ${p.file}`;
  if (SKIPPED.test(t.header) || SKIPPED.test(t.body)) return "the test is skipped or todo";
  if (!REAL_CALL.test(t.body) || !(/\brunCli\(/.test(text) || /from "\.\/process-kit\.ts"/.test(text))) return "the body of this test does not go through runCli or kiln start";
  if (!t.body.split("\n").some((l) => /\bassert(?:\.\w+)?\(/.test(l) && l.includes(kind))) return `no assertion of this test names ${kind}`;
  return undefined;
}

test("every kind that is not waiting has a test with that exact title, not skipped, whose own body goes through runCli or kiln start and asserts the kind", () => {
  assert.deepEqual(Object.keys(PROOF).sort(), [...INTERVENTION_KINDS].sort(), "one entry per kind, no other");
  for (const [kind, p] of Object.entries(PROOF)) {
    if ("waiting" in p) continue;
    assert.equal(whyNot(kind, p, readFileSync(join(ROOT, p.file), "utf8")), undefined, `${kind}: ${p.file}`);
  }
});

const SWITCH_NAMES = new Set(["resume"]); // `kiln resume` is the pause switch of the project, not the resume of a task
const awaitedInTick = (): string[] => [...new Set([...readFileSync(join(ROOT, "engine/src/reconciler/tick.ts"), "utf8").matchAll(/await (\w+)\(/g)].map((m) => m[1]!))].filter((n) => n !== "reconcileTask").sort();

test("a kind that waits for its issue has no command and no duty: the writer takes every kind, and the day one exists the entry is red", () => {
  for (const k of INTERVENTION_KINDS) assert.equal(interventionPayload(k, "x").kind, k, "the writer takes the kind");
  assert.deepEqual(awaitedInTick(), Object.keys(DUTIES).sort(), "the duties of tick.ts and DUTIES are the same set");
  for (const [kind, p] of Object.entries(PROOF)) {
    if (!("waiting" in p)) continue;
    for (const [name, e] of Object.entries(COMMAND_EFFECT)) {
      assert.ok(!("kind" in e && e.kind === kind), `${kind} waits for ${p.waiting} but the command ${name} writes it: give it its real test`);
      assert.ok(name !== kind || SWITCH_NAMES.has(name), `${kind} waits for ${p.waiting} but a command named ${name} exists: give it its real test`);
    }
    for (const [duty, kinds] of Object.entries(DUTIES)) assert.ok(!kinds.includes(kind as InterventionKind), `${kind} waits for ${p.waiting} but the duty ${duty} writes it: give it its real test`);
  }
});

test("the checks see a wrong title, a skipped test, a test of the store only, and a missing assertion", () => {
  const ok = { file: "f.ts", test: "a title" };
  const src = (header: string, body: string) => `const helper = () => runCli(a);\ntest(${header}, async () => {\n${body}\n});\n`;
  const good = src('"a title"', `  await kiln(dir, "x");\n  assert.equal(kinds(s), ["resume"]);`);
  assert.equal(whyNot("resume", ok, good), undefined);
  assert.match(whyNot("resume", { ...ok, test: "another title" }, good) ?? "", /no test with exactly/);
  assert.match(whyNot("resume", ok, good.replace('"a title", async', '"a title", { skip: true }, async')) ?? "", /skipped/);
  assert.match(whyNot("resume", ok, src('"a title"', `  s.getTask(x);\n  assert.equal(kinds(s), ["resume"]);`)) ?? "", /does not go through/);
  assert.match(whyNot("resume", ok, src('"a title"', `  await kiln(dir, "x");\n  assert.ok(true);`)) ?? "", /names resume/);
  assert.match(whyNot("resume", ok, `test("other", () => { kiln(); });\ntest("a title", () => { assert.ok("resume"); });\n`) ?? "", /does not go through/, "the body of this very test, not the file");
});
