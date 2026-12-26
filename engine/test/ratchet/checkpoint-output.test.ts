import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// Ratchet (#199): every commit the engine makes from a work tree goes through `buildCheckpoint`, which leaves new files under
// `workspace.writable_paths` out. (1) Only the checkpoint module calls it, so no second way to commit a work tree appears.
// (2) The two production places that make a CheckpointContext or RecoverContext give the project's writable_paths from the base
// project file (`cfg.project`), never `[]` or something read from the work tree. The type makes the field required; this makes it real.
const ROOT = new URL("../../../", import.meta.url).pathname;

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(p);
    return /\.(ts|mts|mjs|js)$/.test(e.name) ? [p] : [];
  });
}
const prod = sources("engine/src").filter((f) => !/\.test\.ts$/.test(f) && !/test-(kit|fixtures|child|helpers)\.ts$/.test(f));
const text = (f: string): string => readFileSync(join(ROOT, f), "utf8");

test("only the checkpoint module names buildCheckpoint", () => {
  const ALLOWED = ["engine/src/checkpoint/build.ts", "engine/src/checkpoint/checkpoint.ts", "engine/src/checkpoint/index.ts"];
  const names = prod.filter((f) => /(?<![\w$])buildCheckpoint(?![\w$])/.test(text(f)));
  assert.deepEqual(names.sort(), ALLOWED, "commit a work tree through checkpointRun (engine/src/checkpoint/checkpoint.ts), not with a new call of buildCheckpoint");
});

test("the production contexts of the checkpoint carry the writable_paths of the right base project", () => {
  // The loop's own checkpoint: the project of the run (`cfg.project`, read at its base).
  assert.match(text("engine/src/run/docker-workspace.ts"), /outputPaths:\s*cfg\.project\.workspace\?\.writable_paths\s*\?\?\s*\[\]/, "docker-workspace.ts must pass the writable_paths of cfg.project as outputPaths");
  // The recovery of any task: the project file at the base of the recovered assignment, never the caller's project (a path can be source at one base and output at another).
  const recover = text("engine/src/checkpoint/recover.ts");
  // The base of the task, never `assignedSha` (a checkpoint of the agent from run 2 on): the recorded one, else the merge base with the base branch.
  assert.match(recover, /outputPathsOfRun\(ctx,\s*req\.push\.base,\s*a\)/);
  assert.match(recover, /outputPathsAt\(gitDir,\s*a\.baseSha\)/);
  assert.match(recover, /\["merge-base",\s*a\.assignedSha,\s*baseTip\]/);
  assert.ok(!/outputPathsAt\([^)]*assignedSha/.test(recover), "the project file is never read at the clone point");
  for (const f of ["engine/src/run/perform.ts", "engine/src/run/oops.ts"]) assert.match(text(f), /baseSha:\s*d\.cfg\.baseSha/, `${f} must record the base of the task with the assignment`);
  assert.match(recover, /outputPaths:\s*out\.paths/);
  for (const f of ["engine/src/run/runtime.ts", "engine/src/start/externals.ts"]) assert.ok(!/outputPaths/.test(text(f)), `${f} gives the recovery no paths: the recovery reads them at each base`);
  const makers = prod.filter((f) => /(?<![\w$])(checkpointRun|recoverCrashed)\(/.test(text(f)) && !f.startsWith("engine/src/checkpoint/") && f !== "engine/src/run/recovery.ts");
  assert.deepEqual(makers.sort(), ["engine/src/run/docker-workspace.ts", "engine/src/run/runtime.ts", "engine/src/start/externals.ts"], "a new place that calls checkpointRun or recoverCrashed must be added here, with its paths from the right base");
});
