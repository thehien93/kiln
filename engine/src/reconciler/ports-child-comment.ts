// Child process of comment.processes.test.ts: one `commentOnce` for one key against a fake GitHub, on a shared database. Not a test.
import { createInterface } from "node:readline";
import { humanNotifier } from "./notify.ts";
import { adapterFor } from "./ports-testkit.ts";
import { PROJECT, rig } from "./testkit.ts";
import { githubTicketsPort } from "./tickets-port.ts";

const [dbPath, base, marker] = process.argv.slice(2);
if (!dbPath || !base || !marker) throw new Error("usage: ports-child-comment <db> <github base> <marker>");
const r = rig({}, dbPath);
const n = humanNotifier({ store: r.store, project: PROJECT, redact: (t) => t });
const port = githubTicketsPort({ adapter: adapterFor(base), redact: (t) => t, store: r.store, clock: r.clock.now, project: PROJECT, notice: n.notice });

process.stdout.write("ready\n");
const rl = createInterface({ input: process.stdin });
rl.once("line", async () => {
  rl.close();
  let out: { posted?: boolean; error?: string };
  try {
    out = { posted: (await port.commentOnce("1", marker, "hello")).posted };
  } catch (e) {
    out = { error: e instanceof Error ? ((e as { code?: string }).code ?? e.name) : "error" };
  }
  r.store.close();
  process.stdout.write(`${JSON.stringify(out)}\n`, () => process.exit(0));
});
