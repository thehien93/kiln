import { spawn } from "node:child_process";
import { DockerCommandError, DockerTimeoutError, DockerUnavailableError, ExecCallbackError, InvalidSpecError } from "./errors.ts";
import { redact } from "./env.ts";

export interface RunOptions {
  /** docker binary; tests point this at a fake. */
  bin?: string;
  stdin?: Buffer | string;
  /** Open fd handed to the client as its fd 3, for --env-file /dev/fd/3. The caller closes it. */
  fd3?: number;
  /** Required: a docker call that hangs hangs the engine. The client is killed after this many ms and `timedOut` is set. */
  timeoutMs: number;
  /** Limit for stdout and for stderr separately. Past it the client is killed and `truncated` is set. */
  maxOutputBytes?: number;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
  /** Values removed from error text. */
  secrets?: readonly string[];
}

export interface RunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
  truncated: boolean;
}

/** The one limit of every docker call that only creates, starts, inspects, lists or removes (the work itself has its own, longer limit). */
export const DOCKER_QUICK_MS = 30_000;
/** The limit of a quick call: the one given by the caller (tests pass a short one through their options), else DOCKER_QUICK_MS. */
export const quickLimit = (o?: { quickMs?: number }): number => o?.quickMs ?? DOCKER_QUICK_MS;
/** The longest limit of any docker call (the command of an exec, a build): anything above is refused at once. */
export const MAX_DOCKER_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/** The one check of a time limit that ends in a docker call: an integer from `min` to MAX_DOCKER_TIMEOUT_MS. Every boundary that takes a configured limit uses it. */
export function checkTimeoutMs(ms: number, what: string, min = 1): number {
  if (!Number.isInteger(ms) || ms < min || ms > MAX_DOCKER_TIMEOUT_MS) {
    throw new InvalidSpecError(`${what} must be an integer from ${min} to ${MAX_DOCKER_TIMEOUT_MS}: ${String(ms)}`);
  }
  return ms;
}

export const DEFAULT_MAX_OUTPUT = 8 * 1024 * 1024;
const PASS = ["PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY"];

/** The environment of the docker client: a short explicit list, never process.env as a whole. */
export function dockerEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of PASS) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return env;
}

/** Run `docker <args>` with an argument array. Resolves with the result even when exit is non-zero. */
export function runDocker(args: readonly string[], opts: RunOptions): Promise<RunResult> {
  try { checkTimeoutMs(opts.timeoutMs, "timeoutMs"); } catch (e) { return Promise.reject(e); }
  const limit = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
  return new Promise((resolve, reject) => {
    const child = spawn(opts.bin ?? "docker", [...args], { env: dockerEnv(), stdio: [opts.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe", ...(opts.fd3 === undefined ? [] : [opts.fd3])] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const size = { out: 0, err: 0 };
    let timedOut = false;
    let truncated = false;
    let failure: unknown;
    const stop = (): void => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); };
    const timer = setTimeout(() => { timedOut = true; stop(); }, opts.timeoutMs);
    const collect = (kind: "out" | "err", chunks: Buffer[], cb?: (c: Buffer) => void) => (chunk: Buffer): void => {
      if (truncated || failure !== undefined) return;
      // Keep the part of the chunk up to the limit: a chunk that crosses it must not drop the bytes before it (a reader of the first lines would see nothing).
      const room = limit - size[kind];
      const kept = chunk.length > room ? chunk.subarray(0, Math.max(room, 0)) : chunk;
      size[kind] += kept.length;
      if (kept.length > 0) chunks.push(kept);
      if (kept.length < chunk.length) truncated = true;
      try { if (kept.length > 0) cb?.(kept); } catch (e) { failure = new ExecCallbackError(e, opts.secrets ?? []); stop(); }
      if (truncated) stop();
    };
    child.stdout?.on("data", collect("out", out, opts.onStdout));
    child.stderr?.on("data", collect("err", err, opts.onStderr));
    child.once("error", (e: NodeJS.ErrnoException) => {
      if (timer) clearTimeout(timer);
      reject(new DockerUnavailableError(`cannot run docker: ${e.code ?? e.message}`));
    });
    child.once("close", (exitCode, signal) => {
      if (timer) clearTimeout(timer);
      if (failure !== undefined) return reject(failure);
      resolve({ exitCode, signal, stdout: Buffer.concat(out), stderr: Buffer.concat(err), timedOut, truncated });
    });
    if (opts.stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(opts.stdin);
    }
  });
}

/**
 * Like runDocker, but a call that timed out throws DockerTimeoutError (infra). For callers that read the exit code themselves
 * ("does it exist?", "is it running?"): a killed client has no exit code, and that must never be read as "gone".
 */
export async function runDockerChecked(args: readonly string[], opts: RunOptions): Promise<RunResult> {
  const r = await runDocker(args, opts);
  if (r.timedOut) throw new DockerTimeoutError(args[0] ?? "", opts.timeoutMs);
  return r;
}

/** Like runDocker, but a non-zero exit throws DockerCommandError with redacted stderr. Returns trimmed stdout. */
export async function docker(args: readonly string[], opts: RunOptions): Promise<string> {
  const r = await runDockerChecked(args, { maxOutputBytes: 1024 * 1024, ...opts });
  if (r.exitCode !== 0) {
    const text = redact(r.stderr.toString("utf8").trim(), opts.secrets ?? []).slice(0, 2048);
    throw new DockerCommandError(args[0] ?? "", r.exitCode, text);
  }
  return r.stdout.toString("utf8").trim();
}
