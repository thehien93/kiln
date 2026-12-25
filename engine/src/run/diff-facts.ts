import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { diffCheck } from "../gates/index.ts";
import type { DiffFact } from "../gates/index.ts";
import { diffOrigin } from "../publish/index.ts";
import { cleanFor } from "./clean.ts";
import { writeEvent } from "./state.ts";
import type { RunDeps } from "./types.ts";
import type { Store } from "../store/index.ts";

/** What the diff check found for one head, bound to that head and to the base it was measured against (like the graded verdict). */
export const DIFF_CHECKED_EVENT = "run.diffchecked";
/** The tier floor of a head with facts: always `high`, whatever the contract says (spec 7.2). */
export const RISK_FLOOR_EVENT = "risk.floor";
/** An accept of a head WITH facts: it names the digest of the facts the evaluator's brief carried. Finalize needs it. */
export const DIFF_ACCEPTED_EVENT = "eval.diff_accepted";

/** Facts kept in an event, one line each: engine kind, path and line, the cleaned text of the changed line. */
export type StoredFact = { kind: string; path: string; line: number | null; text: string };
export type DiffFactsPayload = {
  sha: string;
  base: string;
  /** The origin of the range: the merge base of `base` and `sha` in engine.git. */
  origin: string;
  facts: StoredFact[];
  /** How many facts the check found before the cut of the event, and whether the check itself cut its list. */
  total: number;
  truncated: boolean;
};

const MAX_STORED = 200;
const MAX_BRIEF_FACTS = 60;
const MAX_BRIEF_BYTES = 12 * 1024;
/** Kinds that no contract can allow: the engine could not compare the tests, so nobody can say what was lost. */
const NEVER_ALLOWED = new Set(["tests_unreadable"]);

export const hasFacts = (p: DiffFactsPayload): boolean => p.facts.length > 0 || p.truncated;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function isFact(v: unknown): v is StoredFact {
  return isRecord(v) && typeof v["kind"] === "string" && typeof v["path"] === "string" && typeof v["text"] === "string" && (v["line"] === null || Number.isSafeInteger(v["line"]));
}

/** A stored payload of the right shape, or undefined: an event that is not of this shape is no result. */
function asPayload(p: unknown): DiffFactsPayload | undefined {
  if (!isRecord(p)) return undefined;
  const { sha, base, origin, facts, total, truncated } = p;
  if (typeof sha !== "string" || typeof base !== "string" || typeof origin !== "string" || !Array.isArray(facts) || !facts.every(isFact)) return undefined;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || typeof truncated !== "boolean") return undefined;
  return { sha, base, origin, facts, total, truncated };
}

/** The recorded result for exactly this head and this base, or undefined. */
export function diffFactsOf(store: Pick<Store, "listEvents">, taskId: string, base: string, head: string): DiffFactsPayload | undefined {
  for (const e of store.listEvents(taskId).filter((x) => x.type === DIFF_CHECKED_EVENT).reverse()) {
    const p = asPayload(e.payload);
    if (p !== undefined && p.sha === head && p.base === base) return p;
  }
  return undefined;
}

const line = (f: StoredFact): string => `${f.kind} ${f.path}${f.line === null ? "" : `:${f.line}`}${f.text === "" ? "" : ` | ${f.text}`}`;

/** The text of the facts for the evaluator's brief and for the next agent: bounded, one line per fact. It is data, fenced as untrusted where it is shown. */
export function factsText(p: DiffFactsPayload): string {
  const shown: string[] = [];
  let bytes = 0;
  for (const f of p.facts.slice(0, MAX_BRIEF_FACTS)) {
    const l = line(f);
    if (bytes + Buffer.byteLength(l) + 1 > MAX_BRIEF_BYTES) break;
    shown.push(l);
    bytes += Buffer.byteLength(l) + 1;
  }
  const rest = Math.max(p.total, p.facts.length) - shown.length;
  return [...shown, ...(p.truncated || rest > 0 ? [`... and ${Math.max(rest, 1)}${p.truncated ? "+" : ""} more facts are not shown`] : [])].join("\n");
}

export const digestOf = (text: string): string => createHash("sha256").update(text).digest("hex");
/** The digest of the facts as the evaluator's brief carries them. */
export const factsDigest = (p: DiffFactsPayload): string => digestOf(factsText(p));

/** True when every fact can be allowed by the contract: it was not cut, and the path of every fact is named in contract.md. */
export function contractAllows(contractMd: string, p: DiffFactsPayload): boolean {
  if (p.truncated || p.total > p.facts.length) return false;
  return p.facts.every((f) => !NEVER_ALLOWED.has(f.kind) && f.path !== "" && contractMd.includes(f.path));
}

export function contractOf(d: Pick<RunDeps, "dossier">): string {
  return readFileSync(join(d.dossier.root, "contract.md"), "utf8");
}

function stored(d: Pick<RunDeps, "agentEnv">, f: DiffFact): StoredFact {
  return { kind: f.kind, path: cleanFor(d, f.path, 300, true), line: f.line, text: cleanFor(d, f.text, 200, true) };
}

/**
 * The diff check of one head (spec 2 P10, 7.2, 7.4), in engine.git from the merge base with the recorded base SHA to the head: never from
 * the workspace. Once per head and base: a later call (a restart) reads the stored result and does not run again. A failure to read the
 * diff throws and writes nothing: there is no result, and so no "clean". Facts or a cut list write the tier floor `high`.
 */
export async function ensureDiffFacts(d: RunDeps, head: string): Promise<DiffFactsPayload> {
  const id = d.cfg.task.task_id;
  const have = diffFactsOf(d.store, id, d.cfg.baseSha, head);
  if (have !== undefined) return have;
  const origin = await diffOrigin(d.git.engineGit, d.cfg.baseSha, head);
  const r = await diffCheck(d.git.engineGit, origin, head);
  const payload: DiffFactsPayload = { sha: head, base: d.cfg.baseSha, origin, facts: r.facts.slice(0, MAX_STORED).map((f) => stored(d, f)), total: r.facts.length, truncated: r.truncated };
  writeEvent(d, { taskId: id, type: DIFF_CHECKED_EVENT, payload });
  if (hasFacts(payload)) writeEvent(d, { taskId: id, type: RISK_FLOOR_EVENT, payload: { tier: "high", reason: "diff_check", headSha: head, base: d.cfg.baseSha, kinds: [...new Set(payload.facts.map((f) => f.kind))] } });
  return payload;
}

/** What Finalize needs for a head: a clean result, or facts that an accepting evaluation named by their digest. */
export function diffClearance(store: Pick<Store, "listEvents">, taskId: string, base: string, head: string): { ok: true; facts: DiffFactsPayload } | { ok: false; why: string } {
  const p = diffFactsOf(store, taskId, base, head);
  if (p === undefined) return { ok: false, why: "no diff check is recorded for this head and base" };
  if (!hasFacts(p)) return { ok: true, facts: p };
  const accepted = store.listEvents(taskId).filter((e) => e.type === DIFF_ACCEPTED_EVENT).map((e) => e.payload).filter(isRecord).some((a) => a["headSha"] === head && a["base"] === base && a["digest"] === factsDigest(p));
  return accepted ? { ok: true, facts: p } : { ok: false, why: "the diff check of this head found facts, and no accepting evaluation names them" };
}
