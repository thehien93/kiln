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

test("the production contexts of the checkpoint carry the writable_paths of the base project", () => {
  const WIRING = ["engine/src/run/docker-workspace.ts", "engine/src/run/runtime.ts"];
  for (const f of WIRING) assert.match(text(f), /outputPaths:\s*cfg\.project\.workspace\?\.writable_paths\s*\?\?\s*\[\]/, `${f} must pass the writable_paths of cfg.project as outputPaths`);
  const makers = prod.filter((f) => /(?<![\w$])(checkpointRun|recoverCrashed)\(/.test(text(f)) && !f.startsWith("engine/src/checkpoint/") && f !== "engine/src/run/recovery.ts");
  assert.deepEqual(makers.sort(), WIRING, "a new place that calls checkpointRun or recoverCrashed must be added here, with its outputPaths from cfg.project");
});
