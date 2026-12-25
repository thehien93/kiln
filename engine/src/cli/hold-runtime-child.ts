// Test child: opens the runtime of `kiln run` (which takes the project lock) and holds it until it is killed.
import { openRuntime } from "../run/runtime.ts";

const [taskFile, repo, home] = process.argv.slice(2);
if (taskFile === undefined || repo === undefined || home === undefined) throw new Error("usage: hold-runtime-child <task.yaml> <repo> <home>");
const rt = await openRuntime({ taskFile, repo, baseBranch: "main", home, env: { ANTHROPIC_API_KEY: "k-0123456789" } });
process.stdout.write("held\n");
setInterval(() => void rt.deps.store.listEvents("krun#1"), 1000);
