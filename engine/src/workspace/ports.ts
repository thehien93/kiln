import { InvalidSpecError } from "./errors.ts";

/** Ports one slot may use per name. Slot n owns `base + n*10 .. base + n*10 + 9` of each declared base. */
export const PORT_STRIDE = 10;
/** Lane of the app the runner starts. */
export const RUNNER_LANE = 0;
/** Lane of the app the evaluator grades: next to the runner's app in the same slot, never the same port. */
export const GRADER_LANE = 1;

const MIN_BASE = 1024;
const MAX_PORT = 65535;

function int(what: string, v: unknown, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new InvalidSpecError(`${what} must be an integer from ${min} to ${max}: ${JSON.stringify(v)}`);
  }
  return v;
}

/** `base + slotIndex*10 + lane`. Deterministic; throws InvalidSpecError for anything out of range. */
export function portFor(base: number, slotIndex: number, lane: number = RUNNER_LANE): number {
  int("port base", base, MIN_BASE, MAX_PORT);
  int("slot index", slotIndex, 0, MAX_PORT);
  int("port lane", lane, 0, PORT_STRIDE - 1);
  const port = base + slotIndex * PORT_STRIDE + lane;
  if (port > MAX_PORT) throw new InvalidSpecError(`port ${port} (base ${base}, slot ${slotIndex}) is above ${MAX_PORT}`);
  return port;
}

/** Ports of one slot for every name in `workspace.ports`, e.g. { app: 3000 } with slot 2 gives { app: 3020 }. */
export function slotPorts(base: Readonly<Record<string, number>>, slotIndex: number, lane: number = RUNNER_LANE): Record<string, number> {
  const entries = Object.entries(base);
  const residues = new Map<number, string>();
  for (const [name, b] of entries) {
    int(`port base of ${name}`, b, MIN_BASE, MAX_PORT);
    const clash = residues.get(b % PORT_STRIDE);
    if (clash !== undefined) throw new InvalidSpecError(`ports ${clash} and ${name} would collide in some slot: their bases differ by a multiple of ${PORT_STRIDE}`);
    residues.set(b % PORT_STRIDE, name);
  }
  return Object.fromEntries(entries.map(([name, b]) => [name, portFor(b, slotIndex, lane)]));
}

/** Network alias of the container that runs the graded app. */
export const APP_ALIAS = "app";
