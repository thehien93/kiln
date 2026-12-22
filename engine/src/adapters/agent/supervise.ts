import { LineSplitter } from "./lines.ts";
import type { LineItem } from "./lines.ts";
import { SANDBOX_UNAVAILABLE, obj } from "./parsed.ts";
import type { EventParser, Final, ParsedEvent } from "./parsed.ts";
import type { AgentEvent, Clock, ExecExit, ExecFn, ExecHandle, ExecRequest, InvalidLines, Tokens } from "./types.ts";

export const MAX_EVENT_TAIL = 200;
export const STDERR_TAIL_CHARS = 4096;
// Kept larger than what is returned so a secret cut by the buffer edge cannot survive: mask first, then take the tail.
const STDERR_KEEP_BYTES = 64 * 1024;

export type StopReason = {
  reason: "timed_out" | "stalled" | "aborted" | "budget_exceeded" | "too_large" | "api_error" | "rate_limited";
  detail: string;
};

export type SuperviseParams = {
  exec: ExecFn;
  request: ExecRequest;
  parser: EventParser;
  clock: Clock;
  timeoutMs: number;
  stallMs: number;
  /** Time between SIGTERM and SIGKILL, and again between SIGKILL and giving up on the exit. */
  killGraceMs: number;
  maxLineBytes: number;
  maxStreamBytes: number;
  budgetUsd: number;
  /** Cost from tokens, when the CLI does not report cost itself. */
  costOf?: (tokens: Tokens) => number | undefined;
  signal?: AbortSignal;
  redact: (text: string) => string;
};

export type Supervised = {
  startError?: string;
  stop?: StopReason;
  final?: Final;
  events: AgentEvent[];
  eventCount: number;
  invalid: InvalidLines;
  linesAfterFinal: number;
  retryEvents: number;
  tokens?: Tokens;
  costUsd?: number;
  sessionId?: string;
  sandboxUnavailable: boolean;
  exit?: ExecExit;
  stderr: string;
  killed: boolean;
  exitConfirmed: boolean;
  durationMs: number;
  /** Things that went wrong around the process without ending the run (a kill call that threw). */
  warnings: string[];
};

function add(a: Tokens | undefined, b: Tokens): Tokens {
  return { input: (a?.input ?? 0) + b.input, cachedInput: (a?.cachedInput ?? 0) + b.cachedInput, output: (a?.output ?? 0) + b.output };
}

class Supervision {
  readonly out: Supervised;
  readonly #p: SuperviseParams;
  readonly #h: ExecHandle;
  readonly #t0: number;
  #stallTimer: unknown;
  #timeoutTimer: unknown;
  #killTimer: unknown;
  #giveUp: (() => void) | undefined;
  #bytes = 0;
  #retriesSinceProgress = 0;
  #lastRetryRateLimited = false;
  #stderrBytes: Buffer = Buffer.alloc(0);

  constructor(p: SuperviseParams, h: ExecHandle) {
    this.#p = p;
    this.#h = h;
    this.#t0 = p.clock.now();
    this.out = {
      events: [],
      eventCount: 0,
      invalid: { oversized: 0, invalidUtf8: 0, malformed: 0, truncated: 0 },
      linesAfterFinal: 0,
      retryEvents: 0,
      sandboxUnavailable: false,
      stderr: "",
      killed: false,
      exitConfirmed: false,
      durationMs: 0,
      warnings: [],
    };
  }

  async run(): Promise<Supervised> {
    const { clock, timeoutMs, signal } = this.#p;
    this.#armStall();
    this.#timeoutTimer = clock.setTimeout(() => this.#stop("timed_out", `no final event within ${timeoutMs} ms`), timeoutMs);
    const onAbort = () => this.#stop("aborted", "the engine aborted the run");
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    const stdoutDone = this.#readStdout();
    const stderrDone = this.#readStderr();
    const exitSafe = this.#h.exit.catch((): ExecExit => ({ code: null, signal: null, startError: "the exit promise of the process rejected" }));
    const exited = exitSafe.then(async (exit) => {
      // A descendant may keep the pipes open after the process died: do not wait for them forever.
      await this.#within(Promise.all([stdoutDone, stderrDone]), this.#p.killGraceMs);
      return exit;
    });
    const gaveUp = new Promise<undefined>((resolve) => {
      this.#giveUp = () => resolve(undefined);
    });
    const exit = await Promise.race([exited, gaveUp]);
    signal?.removeEventListener("abort", onAbort);
    this.#clearAll();
    this.out.exit = exit;
    this.out.exitConfirmed = exit !== undefined;
    this.out.stderr = this.#p.redact(this.#stderrBytes.toString("utf8")).slice(-STDERR_TAIL_CHARS);
    this.out.durationMs = this.#p.clock.now() - this.#t0;
    return this.out;
  }

  #within(work: Promise<unknown>, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = this.#p.clock.setTimeout(resolve, ms);
      void work.then(() => {
        this.#p.clock.clearTimeout(timer);
        resolve();
      });
    });
  }

  #armStall(): void {
    if (this.#stallTimer !== undefined) this.#p.clock.clearTimeout(this.#stallTimer);
    if (this.out.final !== undefined) return;
    this.#stallTimer = this.#p.clock.setTimeout(() => this.#onStall(), this.#p.stallMs);
  }

  #onStall(): void {
    const detail = `no progress event for ${this.#p.stallMs} ms`;
    if (this.#retriesSinceProgress > 0) {
      const reason = this.#lastRetryRateLimited ? "rate_limited" : "api_error";
      this.#stop(reason, `${detail}; the CLI kept retrying the API (${this.#retriesSinceProgress} retries)`);
    } else this.#stop("stalled", detail);
  }

  #clearAll(): void {
    for (const t of [this.#stallTimer, this.#timeoutTimer, this.#killTimer]) if (t !== undefined) this.#p.clock.clearTimeout(t);
  }

  #stop(reason: StopReason["reason"], detail: string): void {
    if (this.out.stop !== undefined || this.out.final !== undefined) return;
    this.out.stop = { reason, detail };
    this.#terminate();
  }

  #terminate(): void {
    if (this.out.killed) return;
    this.out.killed = true;
    const { clock, killGraceMs } = this.#p;
    for (const t of [this.#stallTimer, this.#timeoutTimer]) if (t !== undefined) clock.clearTimeout(t);
    this.#kill("SIGTERM");
    this.#killTimer = clock.setTimeout(() => {
      this.#kill("SIGKILL");
      this.#killTimer = clock.setTimeout(() => this.#giveUp?.(), killGraceMs);
    }, killGraceMs);
  }

  /** A kill that throws or rejects must not stop the escalation or crash the engine. */
  #kill(signal: "SIGTERM" | "SIGKILL"): void {
    killGuarded(this.#h, signal, (w) => this.out.warnings.push(this.#p.redact(w)));
  }

  async #readStdout(): Promise<void> {
    const splitter = new LineSplitter(this.#p.maxLineBytes);
    try {
      for await (const chunk of this.#h.stdout) {
        this.#bytes += chunk.length;
        if (this.#bytes > this.#p.maxStreamBytes) {
          if (this.out.final !== undefined) this.#terminate();
          else this.#stop("too_large", `output exceeded ${this.#p.maxStreamBytes} bytes`);
          return;
        }
        for (const item of splitter.push(chunk)) this.#safeItem(item);
      }
    } catch (err) {
      this.#note("invalid", "stdout", `stdout stream failed: ${err instanceof Error ? err.name : "error"}`);
    }
    const rest = splitter.end();
    if (rest !== undefined) this.#safeItem(rest);
  }

  #safeItem(item: LineItem): void {
    try {
      this.#item(item);
    } catch {
      this.out.invalid.malformed += 1; // a parser that throws on a strange event must not end the run
    }
  }

  async #readStderr(): Promise<void> {
    try {
      for await (const chunk of this.#h.stderr) {
        this.#stderrBytes = Buffer.concat([this.#stderrBytes, chunk]);
        if (this.#stderrBytes.length > STDERR_KEEP_BYTES) this.#stderrBytes = this.#stderrBytes.subarray(-STDERR_KEEP_BYTES);
      }
    } catch {
      // stderr is diagnostic only
    }
    if (SANDBOX_UNAVAILABLE.test(this.#stderrBytes.toString("utf8"))) this.out.sandboxUnavailable = true;
  }

  #note(kind: AgentEvent["kind"], type: string, text?: string): void {
    this.out.eventCount += 1;
    const ev: AgentEvent = { at: this.#p.clock.now() - this.#t0, kind, type };
    if (text !== undefined) ev.text = this.#p.redact(text).slice(0, 500);
    this.out.events.push(ev);
    if (this.out.events.length > MAX_EVENT_TAIL) this.out.events.shift();
  }

  #item(item: LineItem): void {
    const inv = this.out.invalid;
    if (item.kind === "oversized") {
      inv.oversized += 1;
      return this.#note("invalid", "oversized_line", `line of ${item.bytes} bytes dropped`);
    }
    if (item.kind === "invalid_utf8") {
      inv.invalidUtf8 += 1;
      return this.#note("invalid", "invalid_utf8");
    }
    const parsed = this.#json(item.text);
    if (parsed === undefined) {
      if (item.kind === "unterminated") inv.truncated += 1;
      else inv.malformed += 1;
      return this.#note("invalid", item.kind === "unterminated" ? "truncated_line" : "malformed_line");
    }
    if (this.out.final !== undefined) {
      this.out.linesAfterFinal += 1;
      return;
    }
    this.#event(this.#p.parser.parse(parsed));
  }

  #json(text: string): Record<string, unknown> | undefined {
    try {
      return obj(JSON.parse(text) as unknown);
    } catch {
      return undefined;
    }
  }

  #event(ev: ParsedEvent): void {
    const text = ev.text ?? (ev.final?.message !== undefined ? ev.final.message : undefined);
    this.#note(ev.kind, ev.type, text);
    if (ev.sessionId !== undefined) this.out.sessionId = ev.sessionId;
    if (ev.sandboxUnavailable === true) this.out.sandboxUnavailable = true;
    if (ev.kind === "retry") {
      this.out.retryEvents += 1;
      this.#retriesSinceProgress += 1;
      this.#lastRetryRateLimited = ev.rateLimited === true;
    }
    if (ev.kind === "progress" || ev.kind === "init" || ev.kind === "final") {
      this.#retriesSinceProgress = 0;
      this.#armStall();
    }
    if (ev.usage !== undefined) this.out.tokens = add(this.out.tokens, ev.usage);
    if (ev.costUsd !== undefined) this.out.costUsd = ev.costUsd;
    else if (ev.usage !== undefined && this.out.tokens !== undefined) {
      const cost = this.#p.costOf?.(this.out.tokens);
      if (cost !== undefined) this.out.costUsd = cost;
    }
    if (ev.kind === "final" && ev.final !== undefined) this.#finalEvent(ev.final);
    else if (this.out.costUsd !== undefined && this.out.costUsd > this.#p.budgetUsd) {
      this.#stop("budget_exceeded", `reported cost ${this.out.costUsd.toFixed(4)} USD is over the budget of ${this.#p.budgetUsd} USD`);
    }
  }

  #finalEvent(final: Final): void {
    this.out.final = final;
    const { clock, killGraceMs } = this.#p;
    for (const t of [this.#stallTimer, this.#timeoutTimer]) if (t !== undefined) clock.clearTimeout(t);
    // The CLI should exit by itself now; if it lingers, end it. The result stays whatever the final event said.
    if (!this.out.killed) this.#killTimer = clock.setTimeout(() => this.#terminate(), killGraceMs);
  }
}

function killGuarded(h: ExecHandle, signal: "SIGTERM" | "SIGKILL", warn: (w: string) => void): void {
  const fail = (err: unknown) => warn(`kill(${signal}) failed: ${err instanceof Error ? err.name : "error"}`.slice(0, 200));
  try {
    const r = h.kill(signal) as unknown;
    if (typeof (r as { then?: unknown } | undefined)?.then === "function") (r as Promise<unknown>).then(undefined, fail);
  } catch (err) {
    fail(err);
  }
}

function emptyResult(p: SuperviseParams): Supervised {
  return {
    events: [],
    eventCount: 0,
    invalid: { oversized: 0, invalidUtf8: 0, malformed: 0, truncated: 0 },
    linesAfterFinal: 0,
    retryEvents: 0,
    sandboxUnavailable: false,
    stderr: "",
    killed: false,
    exitConfirmed: false,
    durationMs: 0,
    warnings: [],
  };
}

type Started = { handle: ExecHandle } | { error: unknown } | { gaveUp: StopReason };

/**
 * Wait for exec, but not forever: a hung `docker exec` must not outlive timeoutMs or the engine's abort. A handle
 * that arrives after we gave up is killed so no orphan stays behind.
 */
async function start(p: SuperviseParams): Promise<Started> {
  const { clock, signal } = p;
  const pending = Promise.resolve().then(() => p.exec(p.request));
  let timer: unknown;
  let onAbort: (() => void) | undefined;
  const limit = new Promise<Started>((resolve) => {
    timer = clock.setTimeout(
      () => resolve({ gaveUp: { reason: "timed_out", detail: `starting the process did not finish within ${p.timeoutMs} ms (the start hung)` } }),
      p.timeoutMs,
    );
    onAbort = () => resolve({ gaveUp: { reason: "aborted", detail: "the engine aborted the run while the process was starting" } });
    if (signal?.aborted === true) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });
  const result = await Promise.race([pending.then((handle): Started => ({ handle }), (error: unknown): Started => ({ error })), limit]);
  clock.clearTimeout(timer);
  if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  if ("gaveUp" in result) {
    void pending.then(
      (h) => {
        killGuarded(h, "SIGTERM", () => {});
        clock.setTimeout(() => killGuarded(h, "SIGKILL", () => {}), p.killGraceMs);
      },
      () => {},
    );
  }
  return result;
}

/** Start the process and watch it until it is gone. Never throws and always settles. */
export async function supervise(p: SuperviseParams): Promise<Supervised> {
  const started = await start(p);
  if ("handle" in started) return new Supervision(p, started.handle).run();
  const out = emptyResult(p);
  if ("gaveUp" in started) {
    if (started.gaveUp.reason === "aborted") out.stop = started.gaveUp;
    else out.startError = started.gaveUp.detail;
    return out;
  }
  const err = started.error;
  const name = err instanceof Error ? err.name : "error";
  const message = err instanceof Error ? err.message : "";
  out.startError = p.redact(`exec failed (${name}): ${message}`).slice(0, 300);
  return out;
}
