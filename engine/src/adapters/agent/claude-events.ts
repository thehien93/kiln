import { classifyErrorText, num, obj, str } from "./parsed.ts";
import type { EventParser, Final, ParsedEvent } from "./parsed.ts";
import type { Tokens } from "./types.ts";

function claudeUsage(u: Record<string, unknown> | undefined): Tokens | undefined {
  if (u === undefined) return undefined;
  const cached = (num(u.cache_read_input_tokens) ?? 0) + (num(u.cache_creation_input_tokens) ?? 0);
  return { input: (num(u.input_tokens) ?? 0) + cached, cachedInput: cached, output: num(u.output_tokens) ?? 0 };
}

function claudeFinal(e: Record<string, unknown>): Final {
  const subtype = str(e.subtype) ?? "";
  const text = str(e.result);
  if (subtype === "error_max_budget_usd") return { outcome: "budget", message: "Claude stopped at --max-budget-usd" };
  if (subtype === "error_max_structured_output_retries") {
    return { outcome: "output_invalid", message: "Claude could not produce output matching the schema" };
  }
  if (subtype === "error_max_turns") return { outcome: "output_invalid", message: "Claude hit its turn limit" };
  if (subtype === "error_during_execution") return { outcome: "api_error", message: "Claude failed during execution" };
  if (e.is_error === true) {
    const message = text ?? `Claude reported an error (${subtype})`;
    return { outcome: classifyErrorText(message), message };
  }
  const structured = e.structured_output;
  const handoffText = structured !== undefined && structured !== null ? JSON.stringify(structured) : text;
  return { outcome: "ok", handoffText };
}

function retryStatus(e: Record<string, unknown>): number | undefined {
  return num(e.error_status) ?? num(obj(e.error)?.status) ?? num(e.status);
}

/** Parser for `claude -p --output-format stream-json --verbose`. Shapes follow the SDK message types. */
export function createClaudeParser(): EventParser {
  return {
    parse(e: Record<string, unknown>): ParsedEvent {
      const type = str(e.type) ?? "unknown";
      const subtype = str(e.subtype);
      const label = subtype === undefined ? type : `${type}/${subtype}`.slice(0, 64);
      if (type === "system" && subtype === "init") return { kind: "init", type: label, sessionId: str(e.session_id) };
      if (type === "system" && (subtype === "api_retry" || subtype === "api_error")) {
        return { kind: "retry", type: label, rateLimited: retryStatus(e) === 429 };
      }
      if (type === "rate_limit_event") {
        const status = str(obj(e.rate_limit_info)?.status);
        return { kind: status === "rejected" ? "rate_limit" : "other", type: label };
      }
      if (type === "assistant" || type === "user") return { kind: "progress", type: label };
      if (type === "result") {
        return {
          kind: "final",
          type: label,
          sessionId: str(e.session_id),
          costUsd: num(e.total_cost_usd),
          usage: claudeUsage(obj(e.usage)),
          final: claudeFinal(e),
        };
      }
      return { kind: "other", type: label };
    },
  };
}
