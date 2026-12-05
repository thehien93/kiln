import { SANDBOX_UNAVAILABLE, classifyErrorText, num, obj, str } from "./parsed.ts";
import type { EventParser, ParsedEvent } from "./parsed.ts";
import type { Tokens } from "./types.ts";

export type CodexPricing = {
  /** USD per million tokens. `input` is billed for input tokens that were not cached. */
  inputPerMTok: number;
  cachedInputPerMTok: number;
  outputPerMTok: number;
};

/** Codex reports `input_tokens` including `cached_input_tokens`, and `output_tokens` including reasoning tokens. */
export function codexCostUsd(tokens: Tokens, p: CodexPricing): number {
  const fresh = Math.max(0, tokens.input - tokens.cachedInput);
  return (fresh * p.inputPerMTok + tokens.cachedInput * p.cachedInputPerMTok + tokens.output * p.outputPerMTok) / 1e6;
}

function codexUsage(u: Record<string, unknown> | undefined): Tokens | undefined {
  if (u === undefined) return undefined;
  return { input: num(u.input_tokens) ?? 0, cachedInput: num(u.cached_input_tokens) ?? 0, output: num(u.output_tokens) ?? 0 };
}

/**
 * Parser for `codex exec --json`. Stateful: the last agent message is the handoff and is delivered with
 * `turn.completed`. Usage only arrives there, once per turn, so cost cannot be known earlier.
 */
export function createCodexParser(): EventParser {
  let lastMessage: string | undefined;
  return {
    parse(e: Record<string, unknown>): ParsedEvent {
      const type = str(e.type) ?? "unknown";
      if (type === "thread.started") return { kind: "init", type, sessionId: str(e.thread_id) };
      if (type === "turn.started") return { kind: "progress", type };
      if (type === "item.started" || type === "item.updated" || type === "item.completed") {
        const item = obj(e.item);
        const itemType = str(item?.type) ?? "unknown";
        const sandbox = type === "item.completed" && SANDBOX_UNAVAILABLE.test(JSON.stringify(item ?? {}));
        if (itemType === "error") return { kind: "other", type: `${type}/error`, sandboxUnavailable: sandbox };
        if (type === "item.completed" && itemType === "agent_message") lastMessage = str(item?.text);
        return { kind: "progress", type: `${type}/${itemType}`.slice(0, 64), sandboxUnavailable: sandbox };
      }
      if (type === "turn.completed") {
        return { kind: "final", type, usage: codexUsage(obj(e.usage)), final: { outcome: "ok", handoffText: lastMessage } };
      }
      if (type === "turn.failed") {
        const message = str(obj(e.error)?.message) ?? "Codex turn failed";
        const outcome = classifyErrorText(message);
        return { kind: "final", type, final: { outcome, message } };
      }
      if (type === "error") {
        const message = str(e.message) ?? "";
        // Real shape: "Reconnecting... 1/5 (<reason>)". "before retrying" in a context-window error is not a retry.
        if (/^Reconnecting\.\.\. \d+\/\d+/.test(message)) return { kind: "retry", type, rateLimited: /too many requests/i.test(message) };
        return { kind: "other", type, text: message };
      }
      return { kind: "other", type };
    },
  };
}
