// Test child: takes the lock of one task in the given database and holds it until it is killed (another engine process that works on that task).
import { Store } from "../store/index.ts";

const [dbFile, taskId] = process.argv.slice(2);
if (dbFile === undefined || taskId === undefined) throw new Error("usage: hold-task-child <kiln.sqlite> <task id>");
const store = Store.open(dbFile, { clock: () => new Date() });
let lock = store.acquireTaskLock(taskId);
process.stdout.write("held\n");
setInterval(() => { lock = store.renewTaskLock(lock); }, 1000);
