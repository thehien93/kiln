import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EngineStartError, bounded, makeKit, run } from "./testkit.ts";

const CHILD = fileURLToPath(new URL("./hold-lock-child.ts", import.meta.url));

// Lesson AN: recovery, journal healing and slot cleanup act only on what has no live owner; here the owner is another process.
test("AN: while another process owns the project, an engine is refused with that process named, and it recovers, heals and removes nothing", async () => {
  const k = makeKit();
  const child = spawn(process.execPath, [CHILD, join(k.dir, "kiln.sqlite"), "p"], { env: { PATH: process.env["PATH"] ?? "" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let errOut = "";
  child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
  child.stderr.on("data", (d: Buffer) => { errOut += d.toString(); });
  try {
    for (let i = 0; i < 1000 && !out.includes("held"); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(out.includes("held"), `the child holds the project: ${errOut}`);
    await assert.rejects(bounded(run(k.options()), "engine"), (e: unknown) => e instanceof EngineStartError && e.code === "LOCKED" && e.message.includes(`pid ${child.pid}`));
    assert.deepEqual(k.log.filter((l) => l === "recover" || l === "slots" || l === "tick"), [], "nothing ran against the other process's project");
  } finally {
    child.kill("SIGKILL");
    k.ctl.abort();
    k.store.close();
  }
});
