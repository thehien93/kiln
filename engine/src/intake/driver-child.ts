// Child process of driver.processes.test.ts: one intake pass on a shared database and home. Not a test.
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { resolveLimits } from "../contract/index.ts";
import { manualClock } from "../scheduler/testkit.ts";
import { Store } from "../store/index.ts";
import type { CommentOnceReceipt } from "../tracker/types.ts";
import { ASK, FakeTracker, scriptedModel } from "./driver-testkit.ts";
import { intakePass } from "./driver.ts";
import { DEFAULT_RISK_POLICY } from "./types.ts";

const [dbPath, home, sharedArg] = process.argv.slice(2);
if (!dbPath || !home || !sharedArg) throw new Error("usage: driver-child <db> <home> <shared dir>");

/** Comments are recorded in files, so that the markers are shared between processes the way a tracker shares them. */
const shared: string = sharedArg;
class SharedTracker extends FakeTracker {
  override async commentOnce(ref: string, marker: string, text: string): Promise<CommentOnceReceipt> {
    const id = Buffer.from(`${ref}|${marker}`).toString("hex").slice(0, 60);
    let posted = true;
    try { writeFileSync(join(shared, `posted-${id}`), text, { flag: "wx" }); } catch { posted = false; }
    if (posted) appendFileSync(join(shared, "comments.log"), `${text}\n--\n`);
    return { id: 1, at: "2026-12-01T00:00:00Z", posted };
  }
}

const clock = manualClock();
const store = Store.open(dbPath, { clock: clock.now, busyTimeoutMs: 20_000 });
const tracker = new SharedTracker();
tracker.add("42");
const model = scriptedModel([ASK("Which one?")]);
model.delayMs = 400;
const base = model.call.bind(model);
model.call = async (req, grant, signal) => { appendFileSync(join(shared, "calls.log"), `${process.pid}\n`); return base(req, grant, signal); };

process.stdout.write("ready\n");
const rl = createInterface({ input: process.stdin });
rl.once("line", async () => {
  rl.close();
  const rep = await intakePass({
    store, tracker, home, project: "site", limits: resolveLimits({}), policy: DEFAULT_RISK_POLICY, model, modelName: "claude-test-1",
    clock: clock.now, secrets: ["canary-key-0123456789abcdef"], activeSwitch: () => undefined, signal: () => undefined,
  });
  store.close();
  process.stdout.write(`${JSON.stringify({ results: rep.results.map((r) => (r.outcome === "skipped" ? `${r.outcome}:${r.reason}` : r.outcome)) })}\n`, () => process.exit(0));
});
