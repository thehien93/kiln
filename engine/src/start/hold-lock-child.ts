// Test child: takes the slot lock of a project in the given database and holds it until it is killed (another process that owns the project).
import { lockProjectSlots } from "../scheduler/index.ts";
import { Store } from "../store/index.ts";

const [dbFile, project] = process.argv.slice(2);
if (dbFile === undefined || project === undefined) throw new Error("usage: hold-lock-child <kiln.sqlite> <project>");
const store = Store.open(dbFile, { clock: () => new Date() });
const proof = lockProjectSlots(store, project);
process.stdout.write("held\n");
setInterval(() => store.renewTaskLock(proof.lock), 1000);
