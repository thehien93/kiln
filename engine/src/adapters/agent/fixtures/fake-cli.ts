// Stand-in for `claude` and `codex` in tests. It replays a recorded-shape event stream and misbehaves on request.
// Configured only through env (the runner passes the env it was given): FAKE_EVENTS, FAKE_MODE, FAKE_AFTER,
// FAKE_EXIT, FAKE_LATCH (with FAKE_AFTER=latch: exit only once that file exists), FAKE_STDERR, FAKE_RECORD, FAKE_SECRET_VAR (name of the env var whose value echo-input also prints as base64).
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const env = process.env;
const events = env.FAKE_EVENTS === undefined ? Buffer.alloc(0) : readFileSync(env.FAKE_EVENTS);
const mode = env.FAKE_MODE ?? "replay";
const after = env.FAKE_AFTER ?? "exit";

function hang(): void {
  setInterval(() => {}, 1000);
}

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (stdin += d));
process.stdin.on("end", () => void main());

async function main(): Promise<void> {
  // Before the record is written: the record is the tests' "the child is up and behaves" signal.
  if (after === "ignoreterm") process.on("SIGTERM", () => {});
  if (env.FAKE_RECORD !== undefined) {
    writeFileSync(env.FAKE_RECORD, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), stdin, envNames: Object.keys(env).sort() }));
  }
  if (env.FAKE_STDERR !== undefined) process.stderr.write(env.FAKE_STDERR + "\n");
  switch (mode) {
    case "replay":
      process.stdout.write(events);
      break;
    case "truncate":
      process.stdout.write(events.subarray(0, events.length - 40));
      break;
    case "hugeline":
      process.stdout.write("x".repeat(3 * 1024 * 1024) + "\n");
      process.stdout.write(events);
      break;
    case "badutf8":
      process.stdout.write(Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a]));
      process.stdout.write(events);
      break;
    case "trailing":
      process.stdout.write(events);
      process.stdout.write("garbage after the final event\n");
      process.stdout.write(JSON.stringify({ type: "assistant", message: "late" }) + "\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "error_max_budget_usd", is_error: true }) + "\n");
      break;
    case "echo-input": {
      // Echoes the whole env and the prompt, raw and as base64, to stderr and into every free-text field.
      const dump = JSON.stringify({ env, stdin });
      const text = `${dump} b64=${Buffer.from(dump).toString("base64")} ${Buffer.from(env.FAKE_SECRET_VAR === undefined ? "" : (env[env.FAKE_SECRET_VAR] ?? "")).toString("base64")}`;
      const out = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
      process.stderr.write(text + "\n");
      if (process.argv[2] === "exec") {
        out({ type: "thread.started", thread_id: "t" });
        out({ type: "error", message: text });
        out({ type: "item.completed", item: { id: "i", type: "agent_message", text } });
        out({ type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } });
      } else {
        out({ type: "result", subtype: "success", is_error: true, result: text, total_cost_usd: 0 });
      }
      break;
    }
    case "retries":
      process.stdout.write(events);
      setInterval(() => {
        process.stdout.write(JSON.stringify({ type: "system", subtype: "api_retry", error_status: 503 }) + "\n");
      }, 5);
      return;
    case "silent":
      hang();
      return;
    case "exit":
      break;
    default:
      process.stderr.write(`unknown FAKE_MODE ${mode}\n`);
  }
  if (after === "latch") {
    const latch = env.FAKE_LATCH;
    if (latch === undefined) throw new Error("FAKE_AFTER=latch needs FAKE_LATCH");
    const poll = setInterval(() => {
      if (!existsSync(latch)) return;
      clearInterval(poll);
      process.stdout.write("", () => process.exit(Number(env.FAKE_EXIT ?? "0")));
    }, 5);
    return;
  }
  if (after === "hang" || after === "ignoreterm") return hang();
  // Let the pipe drain before exiting.
  process.stdout.write("", () => process.exit(Number(env.FAKE_EXIT ?? "0")));
}
