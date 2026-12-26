import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runCli } from "../cli/commands.ts";
import { PR_ERROR_CLASS } from "../pr/errors.ts";
import { FINDING_CODES, findingKind } from "../reconciler/finding-kind.ts";
import { Store, listEngineEvents } from "../store/index.ts";
import { findingReporter } from "./parts.ts";
import { makeReporter } from "./report.ts";

const NOW = new Date("2026-12-25T10:00:00Z");
async function status(home: string): Promise<string> {
  const out: string[] = [];
  const code = await runCli(["status", "--home", home], { stdout: (s) => void out.push(s), stderr: (s) => void out.push(s) }, { env: {}, cwd: "/nowhere", clock: () => NOW });
  assert.equal(code, 0, out.join(""));
  return out.join("");
}

test("every code of a finding, from the PR client's upper-case errors to the table's refusals, is recorded as an engine event and shown by kiln status", async () => {
  assert.ok(Object.keys(PR_ERROR_CLASS).every((c) => (FINDING_CODES as string[]).includes(c)), "the codes of the PR client are all on the list");
  for (const code of FINDING_CODES) {
    const home = mkdtempSync(join(tmpdir(), "kiln-find-"));
    const store = Store.open(join(home, "kiln.sqlite"), { clock: () => NOW });
    store.createTask({ id: "p#1", project: "p", maxRuns: 1 });
    const rep = makeReporter({ store, project: "p", redact: (t) => t, line: () => undefined });
    findingReporter((kind, text, taskId) => rep.event(kind, text as never, taskId))({ taskId: null, phase: "close-pr", code, detail: "one write failed" });
    const kinds = listEngineEvents(store, "p", 5).events.map((e) => e.kind);
    store.close();
    assert.deepEqual(kinds, [findingKind(code)], `the finding ${code} was recorded under its own kind`);
    assert.match(await status(home), new RegExp(`${findingKind(code).replace(/\./g, "\\.")}: close-pr: one write failed`), `kiln status shows ${code}`);
  }
});

test("a finding that cannot be recorded is itself an engine event of a fixed kind, and the tick goes on", () => {
  const seen: { kind: string; text: string }[] = [];
  findingReporter((kind, text) => {
    if (kind !== "finding.unrecorded") throw new TypeError("an engine event kind is a short fixed word");
    seen.push({ kind, text });
  })({ taskId: "p#1", phase: "pr", code: "GITHUB_REFUSED", detail: "x" });
  assert.equal(seen.length, 1);
  assert.match(seen[0]!.text, /could not be recorded \(pr, code GITHUB_REFUSED\)/);
});
