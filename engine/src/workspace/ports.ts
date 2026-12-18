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

/** Lanes the engine uses. A base set is checked against all of them, whichever lane the caller asks for. */
const USED_LANES = [RUNNER_LANE, GRADER_LANE];

/**
 * Ports of one slot for every name in `workspace.ports`, e.g. { app: 3000 } with slot 2 gives { app: 3020 }.
 * Every (name, slot, lane) port is unique: two names collide when `base + 10*slot + lane` can be equal for
 * some slots and lanes, that is when their bases differ by a multiple of 10 plus or minus a lane gap, so
 * `{ app: 3000, ws: 3001 }` is refused (the runner's `ws` would be the grader's `app`).
 */
export function slotPorts(base: Readonly<Record<string, number>>, slotIndex: number, lane: number = RUNNER_LANE): Record<string, number> {
  const entries = Object.entries(base);
  for (const [name, b] of entries) int(`port base of ${name}`, b, MIN_BASE, MAX_PORT);
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const [n1, b1] = entries[i] ?? ["", 0];
      const [n2, b2] = entries[j] ?? ["", 0];
      const clash = USED_LANES.some((l1) => USED_LANES.some((l2) => (b1 + l1 - b2 - l2) % PORT_STRIDE === 0));
      if (clash) throw new InvalidSpecError(`ports ${n1} and ${n2} would collide in some slot or lane (bases ${b1} and ${b2}); keep their bases at least 2 apart modulo ${PORT_STRIDE}`);
    }
  }
  return Object.fromEntries(entries.map(([name, b]) => [name, portFor(b, slotIndex, lane)]));
}

/** Network alias of the container that runs the graded app. */
export const APP_ALIAS = "app";
