import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanText } from "../state/clean.ts";
import { MIGRATIONS, Store, recordEngineEvent } from "../store/index.ts";
import { runCli } from "./commands.ts";

const NOW = new Date("2026-12-25T10:00:00Z");
async function status(home: string): Promise<string> {
  const out: string[] = [];
  const code = await runCli(["status", "--home", home], { stdout: (s) => void out.push(s), stderr: (s) => void out.push(s) }, { env: {}, cwd: "/nowhere", clock: () => NOW });
  assert.equal(code, 0, out.join(""));
  return out.join("");
}

test("kiln status shows the engine events and the open breaker with the command that resets it", async () => {
  const home = mkdtempSync(join(tmpdir(), "kiln-se-"));
  const s = Store.open(join(home, "kiln.sqlite"), { clock: () => NOW });
  for (const id of ["p#a", "p#b", "p#c"]) {
    s.createTask({ id, project: "p", maxRuns: 1 });
    s.appendEvent({ taskId: id, type: "task.blocked", payload: { reason: "env_error", failure_class: "env" } });
  }
  recordEngineEvent(s, { project: "p", kind: "tick.failed", text: cleanText("Error: tracker down \u001b[31m", (t) => t, 200) });
  recordEngineEvent(s, { project: "p", kind: "dispatch.stopped", taskId: "p#a", text: cleanText("breaker-open", (t) => t, 200) });
  s.close();
  const out = await status(home);
  assert.match(out, /p: dispatch stopped by the breaker \(open\)/);
  assert.match(out, /kiln breaker reset --project p/);
  assert.match(out, /tick\.failed: Error: tracker down/);
  assert.match(out, /dispatch\.stopped \(p#a\): breaker-open/);
  assert.ok(!out.includes("\u001b"));
});

test("a closed breaker and a database from before the engine events table are shown without an error", async () => {
  const home = mkdtempSync(join(tmpdir(), "kiln-se-"));
  const s = Store.open(join(home, "kiln.sqlite"), { clock: () => NOW, migrations: MIGRATIONS.slice(0, 6) });
  s.createTask({ id: "p#1", project: "p", maxRuns: 1 });
  s.close();
  const out = await status(home);
  assert.match(out, /p: breaker closed/);
});
