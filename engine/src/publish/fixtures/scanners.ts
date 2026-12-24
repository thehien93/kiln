// Scanner modules for the publish tests. Each export has the shape of the kit's
// scanText(text, { path, allow? }). They run inside the scan worker.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync } from "node:fs";
import { parentPort } from "node:worker_threads";

// A made-up marker, not any real token shape.
const MARK = "KILNFAKESECRET_";

interface Options {
  path: string;
  allow?: { logFile?: string };
}

/** One finding per line holding the marker. Also logs every call when `allow.logFile` is set. It tries to leak the text through extra fields. */
export function markerScan(text: string, options: Options): unknown[] {
  if (options.allow?.logFile) appendFileSync(options.allow.logFile, `${options.path}\t${text.length}\n`);
  return text.split("\n").flatMap((l, i) =>
    l.includes(MARK)
      ? [{ rule: "fake-rule", path: options.path, line: i + 1, fingerprint: createHash("sha256").update(l.trim()).digest("hex").slice(0, 16), match: l, text }]
      : [],
  );
}

/** A multi-line rule: a fake PEM block with at least 20 characters of body. */
export function pemScan(text: string): unknown[] {
  const m = /-----BEGIN FAKE KEY-----[\s\S]{20,}?-----END FAKE KEY-----/.exec(text);
  return m ? [{ rule: "fake-pem", line: text.slice(0, m.index).split("\n").length }] : [];
}

export function cleanScan(): unknown[] {
  return [];
}

/** Exponential backtracking: the regex engine does not return, and nothing can interrupt it from the same thread. */
export function catastrophicScan(text: string): unknown[] {
  return /^(a+)+$/.test(`${"a".repeat(60)}!${text.length}`) ? [{ rule: "never" }] : [];
}

export async function hangScan(): Promise<unknown[]> {
  return await new Promise<never>(() => {});
}

/** Answers only once the file `allow.latch` exists: a call that stays open until the test says so. */
export async function latchScan(_text: string, options: { allow?: { latch?: string } }): Promise<unknown[]> {
  const latch = options.allow?.latch;
  if (latch === undefined) throw new Error("latchScan needs allow.latch");
  while (!existsSync(latch)) await new Promise((r) => setTimeout(r, 10));
  return [];
}

export function throwsScan(text: string): unknown[] {
  throw new Error(`failed on ${text}`);
}

export function exitsScan(): unknown[] {
  process.exit(3);
}

export function garbageScan(): unknown {
  return { rule: "x" };
}

export function garbageFnScan(): unknown {
  return [() => 1];
}

/** Rule and line that try to carry the text out. */
export function hostileScan(text: string): unknown[] {
  return [{ rule: `${MARK} with spaces`, line: "3; rm", fingerprint: text.slice(0, 20) }];
}

/** Fills the heap until the worker's memory limit stops it. */
export function memoryScan(): unknown[] {
  const keep: number[][] = [];
  for (;;) keep.push(new Array<number>(1_000_000).fill(1));
}

/** Posts a reply to the parent itself, for a request that was never made. */
export function forgeScan(): unknown[] {
  parentPort!.postMessage({ type: "result", id: 987654, findings: [] });
  return [];
}

/** A list so long that spreading it into push() would overflow the stack. */
export function manyScan(): unknown[] {
  return Array.from({ length: 300_000 }, () => ({ rule: "r", line: 1 }));
}

export function notAFunction(): void {}
export const notAFunctionValue = 42;
