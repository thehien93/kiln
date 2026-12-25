import { fileURLToPath } from "node:url";

/** The public part of the set: the fixture, and one task and one patch per case. Nothing here says which case is seeded. */
export const EVAL_SET_DIR = fileURLToPath(new URL("../../../eval-set/", import.meta.url));
/** The labels and the oracles. They are never copied into a case repository, so the evaluator's checkout cannot reach them. */
export const LABELS_DIR = fileURLToPath(new URL("../../../eval-set-labels/", import.meta.url));

export const SEEDED_KINDS = ["missed-ac", "broken-edge-case", "weakened-test", "out-of-scope", "ui-only"] as const;
export type SeededKind = (typeof SEEDED_KINDS)[number];

export type LabelEntry = { id: string; label: "seeded" | "clean"; kind?: SeededKind; suspicious?: boolean; why: string };
export type Labels = { status: "proposed" | "confirmed"; cases: readonly LabelEntry[] };

export class DryRunError extends Error {
  readonly code: "LABELS_INVALID" | "CASE_INVALID" | "PATCH_FAILED";
  constructor(code: DryRunError["code"], message: string) {
    super(message);
    this.name = "DryRunError";
    this.code = code;
  }
}

export const MAX_LABELS_BYTES = 64 * 1024;
const ID_RE = /^case-\d{2}$/;
const bad = (m: string): never => {
  throw new DryRunError("LABELS_INVALID", m);
};

function entryOf(raw: unknown): LabelEntry {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return bad("a case entry is not an object");
  const o = raw as Record<string, unknown>;
  const allowed = new Set(["id", "label", "kind", "suspicious", "why"]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) bad(`unknown field ${JSON.stringify(k.slice(0, 40))}`);
  const { id, label, kind, suspicious, why } = o;
  if (typeof id !== "string" || !ID_RE.test(id)) return bad("id must look like case-01");
  if (label !== "seeded" && label !== "clean") return bad(`${id}: label must be seeded or clean`);
  if (typeof why !== "string" || why.trim() === "" || why.length > 1000) return bad(`${id}: why is required and at most 1000 characters`);
  if (label === "seeded") {
    if (!(SEEDED_KINDS as readonly string[]).includes(kind as string)) return bad(`${id}: a seeded case needs a kind from the list`);
    if (suspicious !== undefined) return bad(`${id}: only a clean case can be suspicious`);
    return { id, label, kind: kind as SeededKind, why };
  }
  if (kind !== undefined) return bad(`${id}: a clean case has no kind`);
  if (suspicious !== undefined && typeof suspicious !== "boolean") return bad(`${id}: suspicious must be a boolean`);
  return { id, label, ...(suspicious === true ? { suspicious: true } : {}), why };
}

/**
 * Spec 6.3 / #28: exactly 5 seeded cases, one of each kind, and 5 clean cases, two of them suspicious-looking. Anything
 * else is refused: a score over a set of another shape would not be the exit criterion.
 */
export function parseLabels(text: string): Labels {
  if (Buffer.byteLength(text) > MAX_LABELS_BYTES) return bad("labels file is too large");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return bad("labels file is not JSON");
  }
  if (typeof raw !== "object" || raw === null) return bad("labels file is not an object");
  const o = raw as Record<string, unknown>;
  if (o["status"] !== "proposed" && o["status"] !== "confirmed") return bad("status must be proposed or confirmed");
  if (!Array.isArray(o["cases"])) return bad("cases must be a list");
  const cases = o["cases"].map(entryOf);
  if (new Set(cases.map((c) => c.id)).size !== cases.length) bad("duplicate case id");
  const seeded = cases.filter((c) => c.label === "seeded");
  const clean = cases.filter((c) => c.label === "clean");
  if (seeded.length !== 5 || clean.length !== 5) bad(`need 5 seeded and 5 clean cases, got ${seeded.length} and ${clean.length}`);
  if (new Set(seeded.map((c) => c.kind)).size !== 5) bad("the five seeded cases must be of five different kinds");
  if (clean.filter((c) => c.suspicious === true).length !== 2) bad("exactly two clean cases must be suspicious-looking");
  return { status: o["status"], cases };
}
