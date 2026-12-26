import { FAILURE_CLASSES, TASK_STATES } from "../store/index.ts";
import type { FailureClass } from "../store/index.ts";
/**
 * The events the metrics read, validated one by one. An event payload is untrusted (an agent or a bug can write
 * anything into it): a payload that does not match is not used, and it is counted and listed as malformed so that
 * a metric never silently ignores data.
 */
export const STATES = TASK_STATES;
const STATE_SET: ReadonlySet<string> = new Set(STATES);

export { FAILURE_CLASSES };
export type { FailureClass };
const CLASS_SET: ReadonlySet<string> = new Set(FAILURE_CLASSES);

export const METRIC_EVENT_TYPES = [
  "run.cost", "run.verified", "task.merged", "task.reverted", "human.intervention", "task.blocked", "task.transition", "eval.verdict", "task.claimed",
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
  | { type: "task.claimed" }
  | { type: "human.intervention"; kind: string; by: string }
  | { type: "eval.verdict"; decision: "accept" | "reject"; headSha: string }
  | { type: "task.blocked"; reason: string; detail: string; failureClass: FailureClass | undefined }
  | { type: "task.transition"; from: string; to: string; reason: string | undefined; detail: string; failureClass: FailureClass | undefined }
);
export type Malformed = { kind: "event" | "task" | "run"; id: string; type: string; why: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.length <= MAX_FIELD;

const classOk = (v: unknown): boolean => v === undefined || (typeof v === "string" && CLASS_SET.has(v));

function fields(type: string, p: Obj): { ok: true; rest: object } | { ok: false; why: string } {
  switch (type) {
    case "run.cost":
      return typeof p["usd"] === "number" && Number.isFinite(p["usd"]) && p["usd"] >= 0 ? { ok: true, rest: { usd: p["usd"] } } : { ok: false, why: "usd must be a finite number >= 0" };
    case "run.verified":
      return typeof p["passed"] === "boolean" ? { ok: true, rest: { passed: p["passed"] } } : { ok: false, why: "passed must be a boolean" };
    case "task.merged":
      return p["by"] === "engine" || p["by"] === "human" ? { ok: true, rest: { by: p["by"] } } : { ok: false, why: 'by must be "engine" or "human"' };
    case "task.claimed":
      return { ok: true, rest: {} };
    case "task.reverted":
      return text(p["sha"]) && p["sha"] !== "" ? { ok: true, rest: {} } : { ok: false, why: "sha must be a non-empty string" };
    case "human.intervention":
      return text(p["kind"]) && p["kind"] !== "" && text(p["by"]) ? { ok: true, rest: { kind: p["kind"], by: p["by"] } } : { ok: false, why: "kind and by must be strings" };
    case "eval.verdict":
      return (p["decision"] === "accept" || p["decision"] === "reject") && text(p["headSha"]) && p["headSha"] !== "" && Number.isInteger(p["findings"])
        ? { ok: true, rest: { decision: p["decision"], headSha: p["headSha"] } } : { ok: false, why: 'decision must be "accept" or "reject", headSha a string and findings an integer' };
    case "task.blocked":
      return text(p["reason"]) && p["reason"] !== "" && (p["detail"] === undefined || text(p["detail"])) && classOk(p["failure_class"])
        ? { ok: true, rest: { reason: p["reason"], detail: p["detail"] ?? "", failureClass: p["failure_class"] } }
        : { ok: false, why: "reason must be a non-empty string, detail a string and failure_class one of the 8 classes" };
    case "task.transition": {
      const reasonOk = (p["reason"] === undefined || text(p["reason"])) && (p["detail"] === undefined || text(p["detail"]));
      if (!text(p["from"]) || typeof p["to"] !== "string" || !STATE_SET.has(p["to"]) || !reasonOk || !classOk(p["failure_class"])) {
        return { ok: false, why: "from, to (a known state), reason and failure_class must be valid" };
      }
      if ((p["to"] === "BLOCKED") !== (p["failure_class"] !== undefined)) return { ok: false, why: "failure_class is required exactly when the target is BLOCKED" };
      return { ok: true, rest: { from: p["from"], to: p["to"], reason: p["reason"], detail: p["detail"] ?? "", failureClass: p["failure_class"] } };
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
