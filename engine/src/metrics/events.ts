/**
 * The events the metrics read, validated one by one. An event payload is untrusted (an agent or a bug can write
 * anything into it): a payload that does not match is not used, and it is counted and listed as malformed so that
 * a metric never silently ignores data.
 */
export const STATES = [
  "INTAKE", "NEEDS_CLARIFICATION", "QUEUED", "PREPARING", "RUNNING", "VERIFYING", "EVALUATING", "PR_OPEN",
  "AWAIT_HUMAN", "MERGE_QUEUED", "MERGED", "LEARNING", "DONE", "BLOCKED", "CANCELLED", "REVERTED",
] as const;
const STATE_SET: ReadonlySet<string> = new Set(STATES);

export const METRIC_EVENT_TYPES = [
  "run.cost", "run.verified", "task.merged", "task.reverted", "human.intervention", "task.blocked", "task.transition",
] as const;

/** A payload bigger than this is not parsed. */
export const MAX_PAYLOAD_CHARS = 65_536;
const MAX_FIELD = 2_000;

export type RawEvent = { seq: number; taskId: string; runId: number | null; type: string; at: string; payload: string | null };
export type Base = { seq: number; taskId: string; runId: number | null; at: Date };
export type ParsedEvent = Base & (
  | { type: "run.cost"; usd: number }
  | { type: "run.verified"; passed: boolean }
  | { type: "task.merged"; by: "engine" | "human" }
  | { type: "task.reverted" }
  | { type: "human.intervention"; kind: string }
  | { type: "task.blocked"; reason: string; detail: string }
  | { type: "task.transition"; from: string; to: string; reason: string | undefined }
);
export type Malformed = { kind: "event" | "task" | "run"; id: string; type: string; why: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.length <= MAX_FIELD;

function fields(type: string, p: Obj): { ok: true; rest: object } | { ok: false; why: string } {
  switch (type) {
    case "run.cost":
      return typeof p["usd"] === "number" && Number.isFinite(p["usd"]) && p["usd"] >= 0 ? { ok: true, rest: { usd: p["usd"] } } : { ok: false, why: "usd must be a finite number >= 0" };
    case "run.verified":
      return typeof p["passed"] === "boolean" ? { ok: true, rest: { passed: p["passed"] } } : { ok: false, why: "passed must be a boolean" };
    case "task.merged":
      return p["by"] === "engine" || p["by"] === "human" ? { ok: true, rest: { by: p["by"] } } : { ok: false, why: 'by must be "engine" or "human"' };
    case "task.reverted":
      return text(p["sha"]) && p["sha"] !== "" ? { ok: true, rest: {} } : { ok: false, why: "sha must be a non-empty string" };
    case "human.intervention":
      return text(p["kind"]) && p["kind"] !== "" && text(p["by"]) ? { ok: true, rest: { kind: p["kind"] } } : { ok: false, why: "kind and by must be strings" };
    case "task.blocked":
      return text(p["reason"]) && p["reason"] !== "" && (p["detail"] === undefined || text(p["detail"]))
        ? { ok: true, rest: { reason: p["reason"], detail: p["detail"] ?? "" } } : { ok: false, why: "reason must be a non-empty string and detail a string" };
    case "task.transition": {
      const reasonOk = p["reason"] === undefined || text(p["reason"]);
      if (!text(p["from"]) || typeof p["to"] !== "string" || !STATE_SET.has(p["to"]) || !reasonOk) return { ok: false, why: "from, to (a known state) and reason must be valid" };
      return { ok: true, rest: { from: p["from"], to: p["to"], reason: p["reason"] } };
    }
    default:
      return { ok: false, why: "unknown event type" };
  }
}

export function parseEvent(raw: RawEvent): { ok: true; event: ParsedEvent } | { ok: false; bad: Malformed } {
  const bad = (why: string) => ({ ok: false as const, bad: { kind: "event" as const, id: String(raw.seq), type: raw.type, why } });
  const at = new Date(raw.at);
  if (Number.isNaN(at.getTime())) return bad("at is not a timestamp");
  if (raw.payload === null) return bad(`payload is larger than ${MAX_PAYLOAD_CHARS} characters`);
  let payload: unknown;
  try {
    payload = JSON.parse(raw.payload);
  } catch {
    return bad("payload is not JSON");
  }
  if (!isObj(payload)) return bad("payload is not an object");
  const f = fields(raw.type, payload);
  if (!f.ok) return bad(f.why);
  return { ok: true, event: { seq: raw.seq, taskId: raw.taskId, runId: raw.runId, at, type: raw.type, ...f.rest } as ParsedEvent };
}
