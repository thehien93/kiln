// Child process of tick.processes.test.ts: one reconciler tick on a shared database. Not a test.
import { createInterface } from "node:readline";
import { rig, sha } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";

const [dbPath] = process.argv.slice(2);
if (!dbPath) throw new Error("usage: tick-child <db>");
const r = rig({}, dbPath);
r.github.addPr({ headRef: "kiln/proj-1", state: "closed", mergedAt: "2026-12-01T00:00:00Z", mergeSha: sha(9), mergedBy: "alice", headSha: sha(2) });

process.stdout.write("ready\n");
const rl = createInterface({ input: process.stdin });
rl.once("line", async () => {
  rl.close();
  const rep = await reconcileTick(r.deps);
  const out = { skipped: rep.skipped.map((s) => s.reason), applied: rep.applied.map((a) => a.event), errors: rep.findings.filter((f) => f.code === "error").map((f) => f.detail) };
  r.store.close();
  process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(0));
});
