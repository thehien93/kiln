import assert from "node:assert/strict";
import { test } from "node:test";
import { makeRedactor } from "../adapters/agent/index.ts";
import { buildCrashHandoff } from "./index.ts";

// Every text of a crash handoff can come from the agent. It is masked first and cut after: three characters of the
// mark stand at each cut here, so the other order, or a text that is not masked, shows characters of the key.

const KEY = Array.from({ length: 24 }, (_, i) => (i * 7919 + 4093).toString(36)).join("-");
const NOTE = 8 * 1024;
type Facts = Parameters<typeof buildCrashHandoff>[0];

const FACTS: Facts = {
  taskId: "proj#1", reason: "r", diffStat: "", changed: [], journal: "", verify: null, eventTail: "", restores: [], redact: makeRedactor({ MODEL_KEY: KEY }),
  assignment: { projectId: "proj", slotId: "s1", runLabel: "r-0001", role: "implement", attempt: 1, agent: { runtime: "claude", model: "m" }, assignedSha: "0".repeat(40), ref: "refs/heads/kiln/proj-1" },
};
const note = (over: Partial<Facts>, head: string): string => buildCrashHandoff({ ...FACTS, ...over }).notes.find((n) => n.startsWith(head))!;
/** A text whose key starts three characters before the cut at `limit`. */
const across = (limit: number): string => `${"z".repeat(limit - 3)}${KEY}`;

test("the diff stat and the journal are masked, then cut at their end", () => {
  for (const [field, head] of [["diffStat", "git diff --stat"], ["journal", "journal (last"]] as const) {
    assert.match(note({ [field]: across(NOTE) }, head), /z\[re\n\[cut: 7 more characters\]$/, field);
  }
});

test("the event tail is masked, then cut at its start", () => {
  assert.match(note({ eventTail: `${KEY}${"y".repeat(NOTE - 3)}` }, "event stream tail"), /^event stream tail:\n\[cut: 7 earlier characters\]\ned\]y+$/);
});

test("the reason is masked, then cut", () => {
  const { summary } = buildCrashHandoff({ ...FACTS, reason: across(500 - "run bị ngắt: ".length) });
  assert.equal(summary.length, 500);
  assert.match(summary, /z\[re$/);
});

test("the paths that were put back are masked, then cut", () => {
  const start = note({ restores: [{ path: "", action: "removed" }] }, "paths not kept").length;
  assert.match(note({ restores: [{ path: across(NOTE - start), action: "removed" }] }, "paths not kept"), /z\[re$/);
});

test("the changed paths are masked", () => {
  assert.deepEqual(buildCrashHandoff({ ...FACTS, changed: [`src/${KEY}.ts`, "a.ts"] }).files_touched, ["src/[redacted].ts", "a.ts"]);
});
