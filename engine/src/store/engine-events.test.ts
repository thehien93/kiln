import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanText } from "../state/clean.ts";
import { MAX_ENGINE_EVENTS_KEPT, Store, listEngineEvents, recordEngineEvent } from "./index.ts";

const open = (): Store => Store.open(join(mkdtempSync(join(tmpdir(), "kiln-ee-")), "k.sqlite"), { clock: () => new Date("2026-12-25T10:00:00Z") });
const clean = (t: string) => cleanText(t, (x) => x.replaceAll("SECRET", "[redacted]"), 200);

test("an engine event is stored cleaned, newest first, and the reader says when it cut", () => {
  const s = open();
  for (let i = 0; i < 5; i++) recordEngineEvent(s, { project: "p", kind: "tick.failed", text: clean(`boom ${i} SECRET \u001b[31m`) });
  recordEngineEvent(s, { project: "other", kind: "tick.failed", text: clean("x") });
  const r = listEngineEvents(s, "p", 3);
  assert.equal(r.events.length, 3);
  assert.equal(r.more, true);
  assert.match(r.events[0]!.text, /^boom 4 \[redacted\]/);
  assert.ok(!r.events[0]!.text.includes("\u001b"));
  assert.equal(r.events[0]!.at, "2026-12-25T10:00:00.000Z");
  s.close();
});

test("a text that was not cleaned does not compile, and a kind that is not a fixed word is refused", () => {
  const s = open();
  // @ts-expect-error a plain string is not CleanText
  const plain = (): void => recordEngineEvent(s, { project: "p", kind: "tick.failed", text: "plain" });
  assert.equal(typeof plain, "function");
  assert.throws(() => recordEngineEvent(s, { project: "p", kind: "Bad Kind\n", text: clean("x") }), TypeError);
  s.close();
});

test("the table keeps the newest MAX rows per project", () => {
  const s = open();
  for (let i = 0; i < MAX_ENGINE_EVENTS_KEPT + 5; i++) recordEngineEvent(s, { project: "p", kind: "k", text: clean(`n${i}`) });
  const n = s.transaction((db) => (db.prepare("SELECT COUNT(*) AS c FROM engine_events WHERE project = 'p'").get() as { c: number }).c);
  assert.equal(n, MAX_ENGINE_EVENTS_KEPT);
  assert.equal(listEngineEvents(s, "p", 1).events[0]!.text, `n${MAX_ENGINE_EVENTS_KEPT + 4}`);
  s.close();
});
