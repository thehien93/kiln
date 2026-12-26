import assert from "node:assert/strict";
import { fakeSecrets } from "./helpers.ts";

// Catastrophic backtracking: the engine scans hostile diffs in-process.
export const MIB = 1024 * 1024;
export const repeatTo = (unit: string, bytes = MIB): string => unit.repeat(Math.ceil(bytes / unit.length)).slice(0, bytes);

/** Every input is built to `bytes`; the counted variants (x40) grow with it, so each input has a small and a large form. */
export function adversarialInputs(bytes: number): [string, string][] {
  const inputs: [string, string][] = [];
  const count = Math.max(1, Math.round((40 * bytes) / MIB));
  for (const [rule, secret] of Object.entries(fakeSecrets())) {
    inputs.push([`${rule}: repeated`, repeatTo(`${secret}\n`, bytes)]);
    inputs.push([`${rule}: near miss`, repeatTo(`${secret.slice(0, -1)}!\n`, bytes)]);
    for (const filler of ["A", "-", "_", "a", "0", ".", "/"]) inputs.push([`${rule}: prefix + ${filler}`, secret.slice(0, 12) + repeatTo(filler, bytes)]);
    inputs.push([`${rule}: halves`, repeatTo(`${secret.slice(0, secret.length >> 1)}${secret.slice(0, secret.length >> 1)}`, bytes)]);
  }
  const head = "-----BEGIN RSA PRIVATE KEY-----";
  for (const unit of ["a: ", "Proc-Type: ", "a:\t", "\\n", "# ", "// ", " ", "\n", "A: b\n"]) {
    inputs.push([`pem: header + ${JSON.stringify(unit)} + !`, `${head}${repeatTo(unit, bytes)}!`]);
    inputs.push([`pem: header + ${JSON.stringify(unit)} counted + !`, `${head}${unit.repeat(count)}!`]);
  }
  inputs.push(["pem: headers", repeatTo(`${head} `, bytes)], ["pem: BEGIN", repeatTo("-----BEGIN ", bytes)], ["pem: BEGIN words", `-----BEGIN ${repeatTo("A ", bytes)}`]);
  inputs.push(["url: scheme", repeatTo("a://x:", bytes)], ["url: long parts", repeatTo(`a://${"x".repeat(64)}:${"y".repeat(128)} `, bytes)]);
  inputs.push(["jwt: parts", repeatTo(`eyJ${"a".repeat(10)}.`, bytes)], ["jwt: long", `eyJ${repeatTo("a", bytes)}`]);
  return inputs;
}

/**
 * CPU time of `fn` (user + system of this process), in ms. The scan is synchronous, so while it runs the process
 * does nothing else; a loaded machine stretches the wall clock but not the CPU time the scan itself needs.
 */
export function cpuMs(fn: () => void): number {
  const t0 = process.cpuUsage();
  fn();
  const d = process.cpuUsage(t0);
  return (d.user + d.system) / 1000;
}

export const SMALL = 64 * 1024;
const GROWTH = MIB / SMALL; // 16: linear work grows 16x between the two sizes, quadratic work 256x
// Linear work grows 16x; n^1.5 work grows 64x and quadratic work 256x. The bound is 2x the linear growth (32x), so
// even n^1.5 is caught when the small input costs more than the noise floor below. A rule whose whole 1 MiB run takes less than about 32 ms
// (= 32x the floor) cannot be shown to grow too fast, and does no harm; the self-test in defenses.test.ts sizes its load for that. It is a security bound: do not raise it to quiet a flake.
const MAX_GROWTH = GROWTH * 2;
// A fixed cost that does not grow with the input (regex setup, JIT) must not make a small input look "too fast".
export const NOISE_FLOOR_MS = 1;
// Both sizes get the same number of samples, taken in turns (small, large, small, ...). Why: unloaded, these rules
// grow 18 to 21x (GC time in the large run is 0). On CI the failures (issue #98) were 32.0, 32.1, 32.5, 32.7 and 33.3x,
// all just over the bound: a 200 ms large sample is hit by contention on a shared host far more often than a 6 ms
// small one, and the old code took the minimum of 5 small but only 3 large samples. The minimum of equally many
// samples taken side by side sees the same quiet windows. The cause is not proven beyond that; this makes the measure
// symmetric and does not touch the bound. There is no retry of the test: more samples only lower a minimum, and
// a rule with n^1.5 or n^2 work stays far above the bound at every sample (see the synthetic-rule test below).
// A small sample is a batch of scans that adds up to at least MIN_SAMPLE_MS of CPU, divided by their number: a single
// 64 KiB scan takes 1 to 6 ms, so its CPU time is decided by timer resolution and noise (CI failed with 1.2 ms for the
// small size and a ratio of 33).
export const MIN_SAMPLE_MS = 20;
const MIN_PAIRS = 5;
const MAX_PAIRS = 15;

// A batch ends by CPU time, but a CPU clock that does not move (cpuMs returns 0) would never end it. So it also ends at
// a number of repetitions and at a wall time, and reaching either is a failure of the test, never "fast enough".
const MAX_BATCH_REPS = 5000;
const MAX_BATCH_WALL_MS = 10_000;

/** CPU time of one scan, from a batch of at least MIN_SAMPLE_MS. The clocks are parameters so a test can stop them. */
export function batchedCpuMs(fn: () => void, cpu: (fn: () => void) => number = cpuMs, now: () => number = Date.now): number {
  const started = now();
  let total = 0;
  let reps = 0;
  do {
    total += cpu(fn);
    reps++;
    if (total < MIN_SAMPLE_MS && (reps >= MAX_BATCH_REPS || now() - started > MAX_BATCH_WALL_MS)) {
      throw new Error(`the CPU clock does not measure this scan: ${reps} repetitions in ${now() - started} ms of wall time added up to ${total} ms of CPU (need ${MIN_SAMPLE_MS} ms); the growth cannot be measured`);
    }
  } while (total < MIN_SAMPLE_MS);
  return total / reps;
}

function growthOf(scan: (text: string) => void, small: string, large: string): { cpuSmall: number; cpuLarge: number; pairs: number } {
  scan(small); // not measured: compiles the rule's code
  let cpuSmall = Infinity;
  let cpuLarge = Infinity;
  let pairs = 0;
  while (pairs < MAX_PAIRS) {
    pairs++;
    cpuSmall = Math.min(cpuSmall, batchedCpuMs(() => scan(small)));
    cpuLarge = Math.min(cpuLarge, cpuMs(() => scan(large)));
    // Stops early only on a pass that holds with the minima so far; a fail always has used all the samples.
    if (pairs >= MIN_PAIRS && cpuLarge <= Math.max(cpuSmall, NOISE_FLOOR_MS) * MAX_GROWTH) break;
  }
  return { cpuSmall: Math.max(cpuSmall, NOISE_FLOOR_MS), cpuLarge, pairs };
}

// Fail fast on a rule that is far beyond the bound. A synchronous scan cannot be interrupted in this process, and a rule
// that is really quadratic needs minutes at 1 MiB (and 7 s at 64 KiB for the regex that the review of PR 164 used). So each
// input is first run at 16 KiB, then once at 64 KiB: linear work grows 4x for 4x the size, n^1.5 8x, n^2 16x, and only a
// growth of 12x or more (3x linear) ends the input there, as a failure. The same is done from 64 KiB to 256 KiB. These
// steps can only turn a pass into a failure above 12x; the bound of 32x at 1 MiB is unchanged. A single 64 KiB sample that
// is over gets one more sample, so one preempted run does not fail an input.
const PROBE = 16 * 1024;
const MID = 256 * 1024;
const STEP_ABORT = 4 * 3;
export const STEP_SAMPLES = 5;

export type Emit = (line: string) => void;

function tooFast(name: string, from: number, cpuFrom: number, to: number, cpuTo: number): string {
  return `${name}: ${cpuFrom.toFixed(1)} ms at ${from} bytes, ${cpuTo.toFixed(1)} ms at ${to} bytes (${(cpuTo / cpuFrom).toFixed(1)}x for 4x the size, over ${STEP_ABORT}x: it grows too fast, stopped before the 1 MiB run)`;
}

function measureInput(scan: (text: string) => void, name: string, texts: { probe: string; small: string; mid: string; large: string }): string | undefined {
  scan(texts.probe); // not measured: compiles the rule's code
  const cpuProbe = Math.max(batchedCpuMs(() => scan(texts.probe)), NOISE_FLOOR_MS);
  // The probe is the minimum of a batch, so the 64 KiB side gets samples to match: the first quiet one decides, a fail has used all of them.
  // (L86: on CI one 64 KiB scan took 27 ms where it takes 3.3 ms alone, twice in a row, while other files used the same CPUs. A rule that is
  // really slow is over the step bound at every sample, so this lowers no bound and passes no rule that grows too fast.)
  let cpuSmall1 = cpuMs(() => scan(texts.small));
  for (let k = 1; k < STEP_SAMPLES && cpuSmall1 > cpuProbe * STEP_ABORT; k++) cpuSmall1 = Math.min(cpuSmall1, cpuMs(() => scan(texts.small)));
  if (cpuSmall1 > cpuProbe * STEP_ABORT) return tooFast(name, PROBE, cpuProbe, SMALL, cpuSmall1);
  const cpuSmall0 = Math.max(batchedCpuMs(() => scan(texts.small)), NOISE_FLOOR_MS);
  const cpuMid = Math.min(...Array.from({ length: 3 }, () => cpuMs(() => scan(texts.mid))));
  if (cpuMid > cpuSmall0 * STEP_ABORT) return tooFast(name, SMALL, cpuSmall0, MID, cpuMid);
  const { cpuSmall, cpuLarge, pairs } = growthOf(scan, texts.small, texts.large);
  if (cpuLarge <= cpuSmall * MAX_GROWTH) return undefined;
  return `${name}: ${cpuSmall.toFixed(1)} ms at ${SMALL} bytes, ${cpuLarge.toFixed(1)} ms at ${MIB} bytes (${(cpuLarge / cpuSmall).toFixed(1)}x, best of ${pairs} each)`;
}

/** `emit` is told before every scan which input and size it is, so a parent that kills a stuck run can name them. */
export function growthRatios(scan: (text: string) => void, inputs: (bytes: number) => [string, string][], opts: { emit?: Emit; stopAtFirst?: boolean } = {}): string[] {
  const emit = opts.emit ?? ((): void => {});
  const by = (bytes: number): Map<string, string> => new Map(inputs(bytes));
  const [probe, small, mid] = [by(PROBE), by(SMALL), by(MID)];
  const bad: string[] = [];
  for (const [name, large] of inputs(MIB)) {
    const traced = (text: string): void => { emit(`step\t${name}\t${text.length}`); scan(text); };
    const message = measureInput(traced, name, { probe: probe.get(name)!, small: small.get(name)!, mid: mid.get(name)!, large });
    if (message !== undefined) bad.push(message);
    if (message !== undefined && opts.stopAtFirst === true) break;
  }
  return bad;
}

// Ratio of CPU time per unit (character) between a long and a short input of the same work. Used by tests whose bound is a
// small ratio (3), where one busy moment on one side decides: so the warm-up is not measured, both sides get the same
// number of samples taken in turns (short, long, short, ...), each side keeps its minimum, and it stops early only on a
// pass. There is no retry of the test and the bound is the caller's. A CPU clock that does not move, or work too small
// to measure, is an error and never a pass.
const MIN_BATCH_MS = 30;
const MAX_CALIBRATE_REPS = 1 << 20;

function calibrate(fn: () => void, cpu: (f: () => void) => number): number {
  fn(); // not measured
  let reps = 1;
  while (cpu(() => { for (let i = 0; i < reps; i++) fn(); }) < MIN_BATCH_MS) {
    reps *= 2;
    if (reps > MAX_CALIBRATE_REPS) throw new Error(`${MAX_CALIBRATE_REPS} repetitions did not add up to ${MIN_BATCH_MS} ms of CPU: the CPU clock does not move or the work is too small to measure`);
  }
  return reps;
}

export function perUnitRatio(
  short: { run: () => void; units: number },
  long: { run: () => void; units: number },
  maxRatio: number,
  cpu: (f: () => void) => number = cpuMs,
): { ratio: number; pairs: number } {
  const repsShort = calibrate(short.run, cpu);
  const repsLong = calibrate(long.run, cpu);
  const sample = (side: { run: () => void; units: number }, reps: number): number =>
    cpu(() => { for (let i = 0; i < reps; i++) side.run(); }) / (reps * side.units);
  let minShort = Infinity;
  let minLong = Infinity;
  let pairs = 0;
  while (pairs < MAX_PAIRS) {
    pairs++;
    minShort = Math.min(minShort, sample(short, repsShort));
    minLong = Math.min(minLong, sample(long, repsLong));
    if (pairs >= MIN_PAIRS && minLong / minShort < maxRatio) break;
  }
  return { ratio: minLong / minShort, pairs };
}

/** Per-character cost of the long input over the short one: linear work is about 1, n^1.5 over a 40x range about 6. */
export const MAX_UNIT_RATIO = 3;
/**
 * A scan that ends early on the long input (a size limit, an `unchecked` exit, a first match) costs about short / long
 * per character, here 1/40 or less; real linear work stays near 1 (0.8 to 1.4 measured). So a ratio below this means the
 * long input was not worked through, and the growth test proved nothing (lesson AR).
 */
export const MIN_UNIT_RATIO = 0.3;
export function assertLinearWork(label: string, short: { run: () => void; units: number }, long: { run: () => void; units: number }): void {
  const { ratio, pairs } = perUnitRatio(short, long, MAX_UNIT_RATIO);
  const per = `per character the long input (${long.units}) cost ${ratio.toFixed(2)}x the short one (${short.units}) after ${pairs} pairs`;
  assert.ok(ratio < MAX_UNIT_RATIO, `${label}: grows too fast: ${per}`);
  assert.ok(ratio > MIN_UNIT_RATIO, `${label}: the long input was not worked through (a scan that ended early): ${per}`);
}
