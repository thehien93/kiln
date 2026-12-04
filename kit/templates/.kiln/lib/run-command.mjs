// Runs one command for verify: explicit env, own process group, bounded output.
//
// The command's output is never held whole. Each log keeps its first and last bytes with a marker for
// the omitted middle, within a cap taken from a shared budget, so a test that prints endlessly neither
// fills the evidence folder (verify.json must still fit) nor the memory of this process. A command that
// prints more than MAX_OUTPUT_BYTES is killed and fails.

import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

export const LOG_CAP_MAX = 64 * 1024;
export const LOG_CAP_MIN = 4 * 1024;
export const LOG_BUDGET = 1024 * 1024;
export const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

export function createBudget(total = LOG_BUDGET) {
  return { left: total };
}

class Capture {
  constructor(cap) {
    this.half = cap >> 1;
    this.head = Buffer.alloc(0);
    this.tail = Buffer.alloc(0);
    this.total = 0;
  }

  add(chunk) {
    this.total += chunk.length;
    let rest = chunk;
    if (this.head.length < this.half) {
      const take = this.half - this.head.length;
      this.head = Buffer.concat([this.head, rest.subarray(0, take)]);
      rest = rest.subarray(take);
    }
    if (rest.length > 0) this.tail = Buffer.concat([this.tail, rest]).subarray(-this.half);
  }

  toBuffer() {
    const omitted = this.total - this.head.length - this.tail.length;
    if (omitted <= 0) return Buffer.concat([this.head, this.tail]);
    return Buffer.concat([this.head, Buffer.from(`\n[... ${omitted} bytes omitted ...]\n`), this.tail]);
  }
}

/**
 * argv runs in `cwd` with exactly `env`. Resolves { code, detail } and never rejects for a command
 * failure (not found, signal, output limit are code != 0). `onChild(child|null)` lets the caller kill it.
 */
export function runCommand(argv, { cwd, env, logPath, budget, onChild }) {
  const cap = Math.min(LOG_CAP_MAX, Math.max(LOG_CAP_MIN, budget.left));
  budget.left -= cap;
  const capture = new Capture(cap);
  return new Promise((done) => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    onChild(child);
    let ended = false;
    let forced;
    const killGroup = () => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    };
    const end = (result) => {
      if (ended) return; // a failed spawn emits both "error" and "close"
      ended = true;
      onChild(null);
      writeFileSync(logPath, capture.toBuffer());
      done(forced ?? result);
    };
    const onData = (chunk) => {
      capture.add(chunk);
      if (capture.total > MAX_OUTPUT_BYTES && forced === undefined) {
        forced = { code: 1, detail: `output limit of ${MAX_OUTPUT_BYTES} bytes exceeded` };
        killGroup();
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    // Anything the command left running would keep the pipes open: kill the group once it has exited.
    child.on("exit", killGroup);
    child.on("error", (error) => {
      const hint = error.code === "ENOENT" ? ` (is "${argv[0]}" installed and on PATH?)` : "";
      end({ code: 127, detail: `could not start: ${error.code ?? error.message}${hint}` });
    });
    child.on("close", (code, signal) => end({ code: code ?? 128, detail: signal ? `killed by ${signal}` : `exit ${code}` }));
  });
}
