// Child process for the crash tests. Not a test file.
// It runs the real push routine against a real store and remote, and stops
// dead at one step so the parent can SIGKILL it there.
import { writeFileSync } from "node:fs";
import { Store } from "../store/index.ts";
import { CLEAN } from "./fixtures/refs.ts";
import { pushBranch, type PushStore } from "./push.ts";

const [killAt, storePath, engineGit, remoteUrl, project, ref, head, base, marker] = process.argv.slice(2) as [
  string, string, string, string, string, string, string, string, string,
];

/** Block this thread for good; the parent kills the process while it waits. */
function hang(): never {
  writeFileSync(marker, "ready\n");
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (;;) Atomics.wait(cell, 0, 0, 60_000);
}

const store = Store.open(storePath, { clock: () => new Date() });
const wrapped: PushStore = {
  reconcilePush: (p, r, h) => store.reconcilePush(p, r, h),
  beginPush: (p, r, s) => {
    const state = store.beginPush(p, r, s);
    if (killAt === "after-begin") hang();
    return state;
  },
  promotePush: (p, r) => {
    if (killAt === "before-promote") hang();
    return store.promotePush(p, r);
  },
  withTaskLock: (id, fn) => store.withTaskLock(id, fn),
};

const result = await pushBranch(wrapped, "task-1", {
  project, engineGit, remoteUrl, ref, head, base, scanner: CLEAN,
});
process.stdout.write(`${JSON.stringify(result)}\n`);
store.close();
