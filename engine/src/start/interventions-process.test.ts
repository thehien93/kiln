import assert from "node:assert/strict";
import { test } from "node:test";
import { runCli } from "../cli/commands.ts";
import { personActs, readNet } from "./fake-net.ts";
import { reader, rig, start, status, stopAndExpect, wait, withDraftPr } from "./process-kit.ts";
import type { Rig } from "./process-kit.ts";

// Acts of a person (#201) through the real `kiln start` process, GitHub at the `fetch` edge, then the real `kiln report` over the same database.
// `resume`, `abandon` and `changes_requested` have no caller yet (#210 and #204): they are tested at the state table and the store.
const ID = "site#1";
const interventions = (r: Rig, id = ID): { kind: string; by: string }[] => {
  const s = reader(r);
  try { return s.listEvents(id).filter((e) => e.type === "human.intervention").map((e) => e.payload as { kind: string; by: string }); } finally { s.close(); }
};
async function report(r: Rig): Promise<string> {
  const out: string[] = [];
  const code = await runCli(["report", "--home", r.home, "--date", new Date().toISOString().slice(0, 10)], { stdout: (x) => void out.push(x), stderr: (x) => void out.push(x) }, { env: {}, cwd: r.home, clock: () => new Date() });
  assert.equal(code, 0, out.join(""));
  return out.join("");
}
const row = (text: string, metric: string): string => text.split("\n").find((l) => l.startsWith(`| ${metric} |`)) ?? "";

test("a merge by a person on GitHub: one intervention naming the person, and the report counts it", async () => {
  const r = await withDraftPr();
  const c = start(r);
  try {
    await wait("PR_OPEN", () => status(r, ID) === "PR_OPEN", c);
    personActs(r.net, [{ do: "merge", pr: readNet(r.net).pulls![0]!.number, sha: "d".repeat(40), by: "maint" }]);
    await wait("the intervention", () => interventions(r).length >= 1, c);
    assert.deepEqual(interventions(r), [{ event: "merged-externally", from: "PR_OPEN", to: "MERGED", kind: "merged_by_person", by: "maint" }]);
    await new Promise((res) => setTimeout(res, 800));
    assert.equal(interventions(r).length, 1, "once, not once per tick");
    const text = await report(r);
    assert.match(row(text, "Human interventions per task"), /1\.00 \(1\/1\)/);
    assert.match(row(text, "Autonomous completion rate"), /no source yet/, "the engine has never merged: no 0 percent");
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});

test("a ticket a person edits after the first claim: the task ends, a new version starts, one intervention, once", async () => {
  const r = await withDraftPr({ hold: true });
  const c = start(r);
  try {
    await wait("the agent runs", () => status(r, ID) === "RUNNING", c);
    await new Promise((res) => setTimeout(res, 600)); // the baseline of the ticket text is read
    personActs(r.net, [{ do: "edit", issue: 1, title: "A different title" }]);
    await wait("the task ended", () => status(r, ID) === "CANCELLED", c);
    assert.deepEqual(interventions(r).map((p) => p.kind), ["new_version_after_claim"]);
    assert.equal(interventions(r)[0]?.by, "unknown", "the engine does not know who edited");
    await new Promise((res) => setTimeout(res, 800));
    assert.equal(interventions(r).length, 1);
    assert.match(await report(r), /Interventions whose doer is unknown \(counted as a person's\): 1/);
    await stopAndExpect(c);
  } finally { c.proc.kill("SIGKILL"); await r.cleanup(); }
});
