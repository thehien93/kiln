import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { projectBreaker } from "../recovery/index.ts";
import { Store } from "../store/index.ts";
import { runCli } from "./commands.ts";

const NOW = new Date("2026-12-25T10:00:00Z");
function setup() {
  const home = mkdtempSync(join(tmpdir(), "kiln-breaker-"));
  const store = Store.open(join(home, "kiln.sqlite"), { clock: () => NOW });
  for (const id of ["p#a", "p#b", "p#c"]) {
    store.createTask({ id, project: "p", maxRuns: 1 });
    store.appendEvent({ taskId: id, type: "task.blocked", payload: { reason: "env_error", failure_class: "env" } });
  }
  const run = async (...args: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(["breaker", "--home", home, ...args], { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) }, { env: { KILN_USER: "alice" }, cwd: home, clock: () => NOW });
    return { code, out: out.join(""), err: err.join("") };
  };
  return { store, run };
}

test("an open breaker is shown with its reason and the command that resets it; reset closes it and names the person", async () => {
  const k = setup();
  assert.equal(projectBreaker(k.store, "p").status, "open");
  const shown = await k.run("--project", "p");
  assert.equal(shown.code, 0);
  assert.match(shown.out, /open for project p/);
  assert.match(shown.out, /kiln breaker reset --project p/);
  const r = await k.run("reset", "--project", "p");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /by alice/);
  assert.match(r.out, /it was open, it is closed/);
  assert.equal(projectBreaker(k.store, "p").status, "closed");
  const ev = k.store.listProjectEvents("p", ["human.intervention"], 5);
  assert.deepEqual(ev.map((e) => e.payload), [{ kind: "breaker_reset", by: "alice" }]);
});

test("reset needs a project that exists, and an extra argument is a usage error", async () => {
  const k = setup();
  assert.equal((await k.run("reset")).code, 2);
  assert.equal((await k.run("reset", "--project", "nope")).code, 1);
  assert.equal((await k.run("reset", "now", "--project", "p")).code, 2);
  assert.equal(projectBreaker(k.store, "p").status, "open", "nothing was written");
});

test("reset on a closed breaker writes no event and says so", async () => {
  const k = setup();
  await k.run("reset", "--project", "p"); // opens, then closes it
  const before = k.store.listProjectEvents("p", ["human.intervention"], 20).length;
  const again = await k.run("reset", "--project", "p");
  assert.equal(again.code, 0);
  assert.match(again.out, /is closed: nothing to reset, nothing was written/);
  assert.equal(k.store.listProjectEvents("p", ["human.intervention"], 20).length, before);
});
