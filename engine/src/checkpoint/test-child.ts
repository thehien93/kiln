// Child process for the crash tests. Not a test file.
// "hold-lock": takes the task lock like a running engine and waits.
// "checkpoint": runs the real checkpoint against a real slot and stops dead at one stage. The parent SIGKILLs it.
import { readFileSync, writeFileSync } from "node:fs";
import { CLEAN } from "../publish/fixtures/refs.ts";
import { openProjectRepos } from "../git/index.ts";
import { Store } from "../store/index.ts";
import { openSlot } from "../workspace/index.ts";
import { checkpointRun } from "./checkpoint.ts";
import type { Stage } from "./checkpoint.ts";

const [mode, cfgPath, marker] = process.argv.slice(2) as [string, string, string];
const cfg = JSON.parse(readFileSync(cfgPath, "utf8")) as {
  storePath: string; taskId: string; projectDir: string; tmpDir: string; remote: string; base: string; assignedSha: string; ref: string;
  runLabel: string; projectId: string; slotId: string; stage: Stage; now: string; image?: string;
};

function hang(): never {
  writeFileSync(marker, "ready\n");
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (;;) Atomics.wait(cell, 0, 0, 60_000);
}

const store = Store.open(cfg.storePath, { clock: () => new Date() });
if (mode === "hold-lock") {
  await store.withTaskLock(cfg.taskId, () => hang());
} else {
  const project = await openProjectRepos(cfg.projectDir);
  const runner = openSlot(cfg.projectId, cfg.slotId).runner;
  const result = await checkpointRun({
    project, store, runner, clock: () => new Date(cfg.now), tmpDir: cfg.tmpDir, outputPaths: [],
    onStage: (s) => { if (s === cfg.stage) hang(); },
  }, {
    project: cfg.projectId, taskId: cfg.taskId, runId: cfg.runLabel, role: "implement", assignedSha: cfg.assignedSha, ref: cfg.ref, handoff: null,
    push: { remoteUrl: cfg.remote, base: cfg.base, scanner: CLEAN },
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
store.close();
