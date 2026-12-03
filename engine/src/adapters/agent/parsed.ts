import type { Tokens } from "./types.ts";

export type FinalOutcome = "ok" | "budget" | "rate_limited" | "api_error" | "output_invalid" | "auth";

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

/** Classify the text of a CLI error. Used for results that carry no machine-readable code. */
export function classifyErrorText(text: string): Exclude<FinalOutcome, "ok" | "budget" | "output_invalid"> {
  if (/not logged in|invalid api key|invalid x-api-key|authentication|unauthori[sz]ed|\b40[13]\b/i.test(text)) return "auth";
  if (/rate.?limit|usage limit|too many requests|\b429\b/i.test(text)) return "rate_limited";
  return "api_error";
}
