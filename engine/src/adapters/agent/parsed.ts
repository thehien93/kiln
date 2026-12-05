import type { Tokens } from "./types.ts";

export type FinalOutcome =
  | "ok"
  | "budget"
  | "rate_limited"
  | "api_error"
  | "output_invalid"
  | "auth"
  | "config_error"
  | "context_exceeded";

export type Final = {
  outcome: FinalOutcome;
  /** The text that should hold the handoff JSON (Claude `structured_output`, Codex last agent message). */
  handoffText?: string;
  message?: string;
};

export type ParsedEvent = {
  kind: "init" | "progress" | "retry" | "rate_limit" | "final" | "other";
  type: string;
  text?: string;
  sessionId?: string;
  usage?: Tokens;
  costUsd?: number;
  /** Retry event caused by HTTP 429. */
  rateLimited?: boolean;
  /** The text of this event shows the Codex sandbox could not start (spike 4). */
  sandboxUnavailable?: boolean;
  final?: Final;
};

export type EventParser = { parse(event: Record<string, unknown>): ParsedEvent };

export const SANDBOX_UNAVAILABLE = /No permissions to create a new namespace/;

export function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

export function obj(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export type ErrorClass = Exclude<FinalOutcome, "ok" | "budget" | "output_invalid">;

/**
 * Fallback for errors that carry no machine-readable fields. Matches message shapes seen from the pinned CLIs
 * (Claude 2.1.336, Codex 0.173.0), never a bare number: "401" or "429" inside other text decides nothing.
 */
export function classifyErrorText(text: string): ErrorClass {
  if (/ran out of room in the model's context window|prompt is too long|context_length_exceeded/i.test(text)) return "context_exceeded";
  if (/model [^\n]{0,80} does not exist|model_not_found|issue with the selected model/i.test(text)) return "config_error";
  if (/\bnot logged in\b|\binvalid (x-)?api key\b|\bincorrect api key\b|\bunauthori[sz]ed\b|authentication_error/i.test(text)) return "auth";
  if (/too many requests|rate[_ ]limit|usage limit/i.test(text)) return "rate_limited";
  return "api_error";
}
