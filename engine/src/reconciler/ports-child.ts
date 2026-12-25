// Child process of ports.processes.test.ts: one reconciler tick with the production revert source on a shared database. Not a test.
import { createInterface } from "node:readline";
import { gitRevertSource } from "./base-source.ts";
import { humanNotifier } from "./notify.ts";
import { PROJECT, rig } from "./testkit.ts";
import { reconcileTick } from "./tick.ts";

const [dbPath, repoDir] = process.argv.slice(2);
if (!dbPath || !repoDir) throw new Error("usage: ports-child <db> <repo>");
const r = rig({}, dbPath);
const n = humanNotifier({ store: r.store, project: PROJECT, redact: (t) => t });
r.deps.base = gitRevertSource({ store: r.store, project: PROJECT, gitDir: repoDir, baseBranch: "main", notify: n.notice });
r.deps.signal = n.signal;

process.stdout.write("ready\n");
const rl = createInterface({ input: process.stdin });
rl.once("line", async () => {
  rl.close();
  const rep = await reconcileTick(r.deps);
  const out = { errors: rep.findings.filter((f) => f.code === "error").map((f) => f.detail) };
  r.store.close();
  process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(0));
});
