// Test child: takes the lock of one task in the given database and holds it until it is killed (another engine process that works on that task).
import { Store, StoreError } from "../store/index.ts";

const [dbFile, taskId] = process.argv.slice(2);
if (dbFile === undefined || taskId === undefined) throw new Error("usage: hold-task-child <kiln.sqlite> <task id>");
const id: string = taskId;
const store = Store.open(dbFile, { clock: () => new Date() });
// The reconciler of a `kiln start` beside takes this lock for a moment on every tick: try again until it is free.
function take() {
  for (;;) {
    try { return store.acquireTaskLock(id); } catch (e) { if (!(e instanceof StoreError) || e.code !== "LOCK_HELD") throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); }
  }
}
let lock = take();
process.stdout.write("held\n");
setInterval(() => { lock = store.renewTaskLock(lock); }, 1000);
