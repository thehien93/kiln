// Child process of concurrency.test.ts: one budget request from its own process. Not a test file.
import { existsSync } from "node:fs";
import { resolveLimits } from "../../contract/index.ts";
import { Store } from "../../store/index.ts";
import { reserveWithBudget } from "../gate.ts";

const [dbPath, taskId, goFile, limitsJson, nowIso = "2026-12-24T10:00:00Z"] = process.argv.slice(2);
if (dbPath === undefined || taskId === undefined || goFile === undefined || limitsJson === undefined) throw new Error("usage: worker <db> <task> <go file> <limits json> [now]");
const now = new Date(nowIso);
const store = Store.open(dbPath, { clock: () => now });
process.stdout.write("ready\n");
while (!existsSync(goFile)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
const r = reserveWithBudget({
  store, limits: resolveLimits({ limits: JSON.parse(limitsJson) }), project: "p", taskId, role: "implement", now, activeSwitch: () => undefined,
});
process.stdout.write(`${JSON.stringify(r.allowed ? { allowed: true, usd: r.decision.reservedUsd } : { allowed: false, reason: r.reason })}\n`);
store.close();
