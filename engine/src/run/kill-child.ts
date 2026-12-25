// Runs `kiln run` in its own process so the docker test can SIGKILL it in the middle of an agent run.
import { createClaudeRunner } from "../adapters/agent/index.ts";
import { runTask } from "./loop.ts";
import { openRuntime } from "./runtime.ts";
import type { RuntimeOptions } from "./runtime.ts";

const o = JSON.parse(process.env["KILL_OPTS"] ?? "{}") as Omit<RuntimeOptions, "env">;
const key = ["sk", "ant", "api03", "CANARY-kill-0123456789"].join("-");
// The scheduler's fence (write, store, slot) is not part of a `kiln run`.
const { write: _w, store: _s, slot: _l, ...own } = o;
const rt = await openRuntime({ ...own, env: { ANTHROPIC_API_KEY: key } });
rt.deps.makeAgent = (exec) => createClaudeRunner({ exec, binary: "/work/tools/agent.mjs" });
const end = await runTask(rt.deps);
process.stdout.write(`END ${JSON.stringify(end)}\n`);
rt.close();
