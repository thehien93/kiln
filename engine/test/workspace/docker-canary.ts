import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Socket } from "node:net";
import { dockerEnv } from "../../src/workspace/docker-cli.ts";

// A canary for the docker tests (#98: "docker start did not answer within 30000 ms" a few times a day on a CI runner, with nothing else
// unusual). Once a second it times three things: `docker version` (the daemon answers at all), `docker ps` (its lock) and `docker start` of one
// tiny labelled container. When one of them takes over SLOW_MS, or the canary's own clock jumps (the process or the machine stood still), it writes
// one block on stderr: the probe and its time, the last lines of `docker events` with their times, the load and the pressure stall information of
// the machine (does it wait for the disk or the memory). Quiet otherwise. Test setup only: no engine source imports this file.
export const CANARY_SLOW_MS = 5_000;
export const CANARY_TICK_MS = 1_000;
const EVENT_LINES = 40;
const SHOWN_EVENTS = 12;

export const canaryEnabled = (env: Readonly<Record<string, string | undefined>>): boolean => env["GITHUB_ACTIONS"] === "true" || env["KILN_DOCKER_CANARY"] === "1";

export interface CanaryOptions {
  bin?: string;
  tickMs?: number;
  slowMs?: number;
  /** Where the lines go; default stderr. */
  write?: (line: string) => void;
  /** `/proc` by default; tests give a folder with a loadavg and pressure/{io,memory,cpu}. */
  procDir?: string;
  now?: () => number;
  /** The wait between two ticks; a test replaces it to move the clock exactly there (L10: a jump in the middle of a probe is a slow probe, not a gap). */
  pause?: (ms: number) => Promise<void>;
}

const secs = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;
const clock = (t: number): string => new Date(t).toISOString().slice(11, 23);

export function machineState(procDir = "/proc"): string[] {
  const one = (name: string, path: string): string => {
    try { return `${name}: ${readFileSync(`${procDir}/${path}`, "utf8").trim().replace(/\n/g, " | ")}`; } catch { return `${name}: not available`; }
  };
  return [one("loadavg", "loadavg"), one("pressure io", "pressure/io"), one("pressure memory", "pressure/memory"), one("pressure cpu", "pressure/cpu")];
}

type Run = (args: string[], timeoutMs: number) => Promise<{ ms: number; ok: boolean }>;

function runner(bin: string, now: () => number): Run {
  return (args, timeoutMs) => new Promise((resolve) => {
    const t0 = now();
    execFile(bin, args, { env: dockerEnv(), timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1 << 20 }, (e) => resolve({ ms: now() - t0, ok: e === null }));
  });
}

/** Starts the canary; the returned function stops it and removes its container. */
export function startDockerCanary(opts: CanaryOptions = {}): () => void {
  const bin = opts.bin ?? "docker";
  const tick = opts.tickMs ?? CANARY_TICK_MS;
  const slow = opts.slowMs ?? CANARY_SLOW_MS;
  const write = opts.write ?? ((l: string): void => void process.stderr.write(`${l}\n`));
  const now = opts.now ?? Date.now;
  const run = runner(bin, now);
  const label = `canary-${randomBytes(4).toString("hex")}`;
  const events: string[] = [];
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const pause = opts.pause ?? ((ms: number): Promise<void> => new Promise((r) => { timer = setTimeout(r, ms); timer.unref(); }));
  let containerId = "";

  const ev = spawn(bin, ["events", "--format", "{{.Type}} {{.Action}} {{.Actor.Attributes.name}}"], { env: dockerEnv(), stdio: ["ignore", "pipe", "ignore"] });
  ev.on("error", () => {});
  let partial = "";
  ev.stdout.on("data", (c: Buffer) => {
    partial += c.toString("utf8");
    for (let nl = partial.indexOf("\n"); nl >= 0; nl = partial.indexOf("\n")) {
      events.push(`${clock(now())} ${partial.slice(0, nl).slice(0, 160)}`);
      partial = partial.slice(nl + 1);
      if (events.length > EVENT_LINES) events.shift();
    }
  });
  ev.unref();
  (ev.stdout as unknown as Socket).unref();

  const report = (what: string): void => {
    write(`[docker-canary] ${what} at ${clock(now())}`);
    for (const l of machineState(opts.procDir)) write(`[docker-canary]   ${l}`);
    for (const l of events.slice(-SHOWN_EVENTS)) write(`[docker-canary]   event ${l}`);
  };

  const setup = async (): Promise<void> => {
    const imgs = await new Promise<string>((resolve) => execFile(bin, ["image", "ls", "--format", "{{.Repository}}:{{.Tag}}"], { env: dockerEnv(), timeout: 30_000 }, (e, out) => resolve(e === null ? String(out) : "")));
    const image = imgs.split("\n").find((l) => l !== "" && !l.includes("<none>"));
    if (image === undefined) return;
    await new Promise<void>((resolve) => execFile(bin, ["create", "--label", `kiln.test=${label}`, "--entrypoint", "sh", image, "-c", "true"], { env: dockerEnv(), timeout: 30_000 }, (e, out) => { if (e === null) containerId = String(out).trim(); resolve(); }));
  };

  let last = now();
  const loop = async (): Promise<void> => {
    if (stopped) return;
    const began = now();
    if (began - last > slow) report(`the canary's own clock jumped ${secs(began - last)} between two ticks (the process or the machine stood still)`);
    for (const [name, args] of [["docker version", ["version", "--format", "{{.Server.Version}}"]], ["docker ps", ["ps", "-q", "--filter", `label=kiln.test=${label}`]], ["docker start", containerId === "" ? [] : ["start", containerId]]] as const) {
      if (args.length === 0 || stopped) continue;
      const r = await run([...args], 120_000);
      if (r.ms >= slow) report(`${name} took ${secs(r.ms)}${r.ok ? "" : " and failed or was killed"}`);
    }
    last = now();
    if (stopped) return;
    await pause(tick);
    void loop();
  };

  void setup().then(() => { if (!stopped) void loop(); });
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    ev.kill("SIGKILL");
    if (containerId !== "") { try { execFileSync(bin, ["rm", "-f", containerId], { env: dockerEnv(), timeout: 30_000, stdio: "ignore" }); } catch { /* the label kiln.test=<id> names it for a sweep */ } }
  };
  process.once("exit", stop);
  return stop;
}

let started = false;
/** Idempotent over the process; only where `canaryEnabled` says so. */
export function watchDaemon(env: Readonly<Record<string, string | undefined>> = process.env): void {
  if (started || !canaryEnabled(env)) return;
  started = true;
  startDockerCanary();
}
