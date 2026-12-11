import { PassThrough } from "node:stream";
import type { ExecFn, ExecHandle } from "../adapters/agent/index.ts";
import { execInContainer, killContainerProcesses } from "../workspace/index.ts";
import type { ContainerHandle } from "../workspace/index.ts";

/** Above the agent adapter's own stream cap (64 MiB), so the adapter, not `docker exec`, decides when output is too much. */
const MAX_OUTPUT = 128 * 1024 * 1024;

/**
 * The agent CLI as a `docker exec` in the runner container. The env goes through an fd (never the arguments),
 * the prompt on stdin. Killing the client would leave the agent running inside, so `kill` kills every process
 * of the container (and starts it again, as the checkpoint will need it).
 */
export function containerExec(runner: ContainerHandle): ExecFn {
  return async (req): Promise<ExecHandle> => {
    const out = new PassThrough();
    const err = new PassThrough();
    const done = execInContainer(runner, {
      args: req.argv, env: req.env, stdin: req.stdin, ...(req.cwd === undefined ? {} : { cwd: req.cwd }), maxOutputBytes: MAX_OUTPUT,
      onStdout: (c) => void out.write(c), onStderr: (c) => void err.write(c),
    });
    const exit = done.then(
      (r) => ({ code: r.exitCode, signal: r.signal }),
      (e: unknown) => ({ code: null, signal: null, startError: e instanceof Error ? e.message.slice(0, 300) : "docker exec failed" }),
    ).finally(() => { out.end(); err.end(); });
    return { stdout: out, stderr: err, exit, kill: () => void killContainerProcesses(runner).catch(() => undefined) };
  };
}

export type LineSink = (line: string) => void;

/** Copies every complete stdout line to `sink` while passing the bytes on unchanged. A partial last line is flushed at the end. */
export function tapExec(inner: ExecFn, sink: LineSink): ExecFn {
  return async (req) => {
    const h = await inner(req);
    return { ...h, stdout: tap(h.stdout, sink) };
  };
}

async function* tap(source: AsyncIterable<Uint8Array>, sink: LineSink): AsyncGenerator<Uint8Array> {
  const dec = new TextDecoder("utf-8", { fatal: false });
  let pending = "";
  for await (const chunk of source) {
    pending += dec.decode(chunk, { stream: true });
    let nl = pending.indexOf("\n");
    while (nl >= 0) {
      sink(pending.slice(0, nl));
      pending = pending.slice(nl + 1);
      nl = pending.indexOf("\n");
    }
    if (pending.length > 1024 * 1024) pending = pending.slice(-4096);
    yield chunk;
  }
  if (pending !== "") sink(pending);
}
