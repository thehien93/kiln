// Child process used by the store tests. Not a test file itself.
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Store, StoreError } from "../index.ts";

const [mode, dbPath, a, b, c] = process.argv.slice(2);
if (!mode || !dbPath) throw new Error("usage: worker <mode> <db> ...");

const clock = () => new Date();
const say = (line: string) => process.stdout.write(`${line}\n`);
const hang = () => setInterval(() => {}, 1000);

function openStore(): Store {
  return Store.open(dbPath!, { clock });
}

switch (mode) {
  case "reserve": {
    // Reserve until the store refuses; report the ids this process got.
    const store = openStore();
    const ids: number[] = [];
    // Barrier 1 (go file b): start together. Barrier 2 (go file c): every worker
    // already holds one run, so no worker can win them all.
    say("ready");
    const waitForFile = (f: string) => {
      while (!existsSync(f)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    };
    waitForFile(b!);
    ids.push(store.reserveRun(a!, "implementer").id);
    say("first");
    waitForFile(c!);
    for (let i = 0; i < 400; i++) {
      try {
        ids.push(store.reserveRun(a!, "implementer").id);
      } catch (err) {
        if (!(err instanceof StoreError) || err.code !== "MAX_RUNS_EXCEEDED") throw err;
        break;
      }
    }
    store.close();
    say(JSON.stringify(ids));
    break;
  }
  case "hold-lock": {
    const store = openStore();
    try {
      store.acquireTaskLock(a!);
    } catch (err) {
      if (!(err instanceof StoreError) || err.code !== "LOCK_HELD") throw err;
      say("refused");
      store.close();
      break;
    }
    say("locked");
    hang();
    break;
  }
  case "write-events": {
    const store = openStore();
    for (let i = 1; i <= 5; i++) store.appendEvent({ taskId: a!, type: "tick", payload: { i } });
    say("ready");
    for (let i = 6; ; i++) store.appendEvent({ taskId: a!, type: "tick", payload: { i } });
  }
  case "begin-push": {
    const store = openStore();
    store.beginPush(a!, b!, c!);
    say("pending");
    hang();
    break;
  }
  case "uncommitted": {
    const db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT INTO events (task_id, type, payload, at) VALUES (?, 'ghost', 'null', 'x')").run(a!);
    say("ready");
    hang();
    break;
  }
  default:
    throw new Error(`unknown mode ${mode}`);
}
