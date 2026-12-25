import { isAbsolute } from "node:path";
import { Worker } from "node:worker_threads";
import { PublishError } from "./errors.ts";

/**
 * A scanner is named, not passed: a function cannot cross into a worker. The
 * export has the shape of `scanText(text, { path, allow? })` from the kit's
 * secret-scan.mjs and returns a list of findings with `rule` and `line`.
 *
 * SECURITY: `modulePath` must be the engine's own copy, taken from its own
 * `kit/` directory. Never a file from a workspace, a clone or a branch: the
 * module is executed (with the engine's file access) in the scan worker.
 * `assertNoSecrets` refuses a path inside the project's directory (the one that
 * holds engine.git), which is the most a path check can do without new
 * parameters; passing the right file is the caller's job.
 */
export interface ScannerRef {
  /** Absolute path of the module. */
  modulePath: string;
  exportName: string;
  /** Handed to the scanner as `options.allow`, as it is (structured clone). */
  allow?: unknown;
}

export interface ScanLimits {
  /** One scan call. */
  fileTimeoutMs: number;
  /** All scan calls of one push, and starting the worker. */
  totalTimeoutMs: number;
  /** Heap of the worker. */
  memoryMb: number;
  /** Scan calls per push. */
  maxItems: number;
  /** Text handed to the scanner per push. */
  maxTotalBytes: number;
}

export const DEFAULT_SCAN_LIMITS: ScanLimits = {
  fileTimeoutMs: 5_000,
  totalTimeoutMs: 60_000,
  memoryMb: 256,
  maxItems: 5_000,
  maxTotalBytes: 64 * 1024 * 1024,
};

type Reply =
  | { type: "ready" }
  | { type: "init-failed" }
  | { type: "result"; id: number; findings: unknown }
  | { type: "threw"; id: number }
  | { type: "garbage"; id: number };

interface Waiter {
  /** The only reply this wait takes; anything else, from code that can post to the parent itself, fails the scan. */
  expects: (r: Reply) => boolean;
  accept: (r: Reply) => void;
  reject: (e: PublishError) => void;
  timer: NodeJS.Timeout;
}

function block(code: "UNSCANNABLE" | "SCANNER_FAILED" | "ABORTED", message: string): PublishError {
  return new PublishError(code, `push blocked: ${message}`);
}

export function assertScannerRef(ref: ScannerRef): void {
  if (typeof ref?.modulePath !== "string" || !isAbsolute(ref.modulePath) || ref.modulePath.includes("\0")) {
    throw new PublishError("INVALID_ARGUMENT", "scanner.modulePath must be an absolute path");
  }
  if (typeof ref.exportName !== "string" || !/^[A-Za-z_$][\w$]*$/.test(ref.exportName)) {
    throw new PublishError("INVALID_ARGUMENT", "scanner.exportName must be an identifier");
  }
}

/**
 * TIMERS. `totalTimeoutMs` is one clock for the whole push and it starts in the constructor, so it counts the worker's
 * start-up (loading the scanner module), every scan call and the waits between them. That is deliberate: it is the
 * longest a push can be held by the scanner, whatever the scanner does. The consequence is that a caller must pick a
 * value well above the start-up time of a worker on a loaded machine (seconds); a short value fires inside `open()`.
 * `open()` also waits for the first reply for at most `totalTimeoutMs`. `fileTimeoutMs` is a second clock that starts
 * when one call is posted, so it does not count start-up. A test that needs a short push limit fakes `setTimeout`
 * and ticks it (see scan-pool.test.ts), it does not use a short real value.
 *
 * One worker thread for one push. Every failure of the scanner (too slow, too
 * big, out of memory, exits, throws, answers with garbage) is an error that
 * blocks the push: content that was not scanned is not assumed clean.
 */
export class ScanSession {
  readonly #worker: Worker;
  readonly #limits: ScanLimits;
  #waiter: Waiter | null = null;
  #failure: PublishError | null = null;
  #exited = false;
  #nextId = 1;
  #items = 0;
  #bytes = 0;
  #totalTimer: NodeJS.Timeout | undefined;
  #onAbort: (() => void) | undefined;
  #signal: AbortSignal | undefined;

  private constructor(ref: ScannerRef, limits: ScanLimits, signal: AbortSignal | undefined) {
    this.#limits = limits;
    this.#signal = signal;
    this.#worker = new Worker(new URL("./scan-worker.ts", import.meta.url), {
      workerData: { modulePath: ref.modulePath, exportName: ref.exportName, allow: ref.allow },
      resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb, maxYoungGenerationSizeMb: 16 },
      env: {},
      execArgv: [],
      stdout: true,
      stderr: true,
    });
    // What the scanner prints could quote the text it scanned: read it and drop it.
    this.#worker.stdout.resume();
    this.#worker.stderr.resume();
    this.#worker.on("message", (m: Reply) => {
      if (this.#failure) return; // already condemned: whatever it says now is not an answer
      const w = this.#waiter;
      if (w?.expects(m)) {
        w.accept(m);
        return;
      }
      // A reply nobody asked for, or for another request: the scanner is not to be trusted any more.
      this.#failure ??= block("SCANNER_FAILED", "the scanner answered out of turn");
      void this.#worker.terminate();
    });
    this.#worker.on("error", (e: Error & { code?: string }) => {
      this.#failure ??= e.code === "ERR_WORKER_OUT_OF_MEMORY"
        ? block("UNSCANNABLE", `the scanner ran out of memory (limit ${limits.memoryMb} MB)`)
        : block("SCANNER_FAILED", "the scanner crashed");
    });
    this.#worker.on("exit", () => {
      this.#exited = true;
      this.#fail(this.#failure ?? block("SCANNER_FAILED", "the scanner exited"));
    });
    this.#totalTimer = setTimeout(() => {
      this.#failure ??= block("UNSCANNABLE", `the scan took longer than ${limits.totalTimeoutMs} ms for this push`);
      void this.#worker.terminate();
    }, limits.totalTimeoutMs);
    if (signal) {
      this.#onAbort = () => {
        this.#failure ??= block("ABORTED", "the task lock was lost; scan stopped");
        void this.#worker.terminate();
      };
      if (signal.aborted) this.#onAbort();
      else signal.addEventListener("abort", this.#onAbort, { once: true });
    }
  }

  static async open(ref: ScannerRef, limits: ScanLimits, signal?: AbortSignal): Promise<ScanSession> {
    assertScannerRef(ref);
    const s = new ScanSession(ref, limits, signal);
    try {
      const first = await s.#wait(limits.totalTimeoutMs, (r) => r.type === "ready" || r.type === "init-failed");
      if (first.type !== "ready") throw block("SCANNER_FAILED", "the scanner module could not be loaded");
    } catch (e) {
      await s.close();
      throw e;
    }
    return s;
  }

  #fail(e: PublishError): void {
    const w = this.#waiter;
    if (!w) return;
    this.#waiter = null;
    clearTimeout(w.timer);
    w.reject(e);
  }

  /** Wait for one reply from the worker, or kill it when `ms` pass. */
  #wait(ms: number, expects: (r: Reply) => boolean): Promise<Reply> {
    if (this.#exited) return Promise.reject(this.#failure ?? block("SCANNER_FAILED", "the scanner exited"));
    return new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#failure ??= block("UNSCANNABLE", `the scanner did not answer within ${ms} ms`);
        void this.#worker.terminate();
      }, ms);
      this.#waiter = {
        expects,
        timer,
        accept: (r) => {
          clearTimeout(timer);
          this.#waiter = null;
          resolve(r);
        },
        reject,
      };
    });
  }

  /** Raw findings for one text. Caps are checked before the text is sent. */
  async scan(text: string, path: string): Promise<unknown[]> {
    this.#items++;
    this.#bytes += Buffer.byteLength(text);
    if (this.#items > this.#limits.maxItems) throw block("UNSCANNABLE", `more than ${this.#limits.maxItems} items to scan`);
    if (this.#bytes > this.#limits.maxTotalBytes) throw block("UNSCANNABLE", `more than ${this.#limits.maxTotalBytes} bytes to scan`);
    const id = this.#nextId++;
    const reply = this.#wait(this.#limits.fileTimeoutMs, (r) => (r.type === "result" || r.type === "threw" || r.type === "garbage") && r.id === id);
    this.#worker.postMessage({ id, text, path });
    const r = await reply;
    if (r.type === "threw") throw block("SCANNER_FAILED", "the scanner threw");
    if (r.type === "garbage" || r.type !== "result" || !Array.isArray(r.findings)) {
      throw block("SCANNER_FAILED", "the scanner returned something that is not a list");
    }
    return r.findings as unknown[];
  }

  async close(): Promise<void> {
    clearTimeout(this.#totalTimer);
    if (this.#onAbort) this.#signal?.removeEventListener("abort", this.#onAbort);
    if (!this.#exited) await this.#worker.terminate();
  }
}
