import { Ajv } from "ajv";
import { IntakeError } from "./errors.ts";
import { bytes } from "./text.ts";
import type { ReadinessLlm } from "./llm.ts";

/*
 * The one place where the engine talks to the model API by itself (not through an agent CLI): the readiness check of an
 * intake (spec 3). One HTTPS request with no tools, no files and no repo; the only content is the fenced ticket.
 * engine/test/ratchet/anthropic-callers.test.ts allows no other file to name the endpoint.
 */

/** Fixed: no project file, environment variable or ticket can change where the key is sent. */
export const ANTHROPIC_ENDPOINT = "https://api.anthropic.com/v1/messages";
/** The current API version (docs: "API versions"). Sent as is; the request uses none of what that version removed (temperature, top_p, top_k). */
export const ANTHROPIC_VERSION = "2026-10-21";
export const KEY_ENV_NAME = "ANTHROPIC_API_KEY";

/**
 * Output cap of one call. It must leave room for THINKING: thinking tokens count toward `max_tokens` and are billed as output,
 * and on the current models thinking is always on (Fable 5.x, Mythos 5.x, Opus 5.5) or on when the field is omitted (Opus 5,
 * Sonnet 5.x, Haiku 5.5). The answer itself is about 1,600 characters at most (5 questions of 300). Thinking is kept short by
 * `effort: "low"`, never by `thinking: disabled`, which several models refuse (400) at some effort levels.
 */
export const MAX_OUTPUT_TOKENS = 16_000;
export const EFFORT = "low";
export const DEFAULT_TIMEOUT_MS = 60_000;
/** The answer cap in bytes: a token is at least one byte, and a body above this is refused (it is not the answer we asked for). */
export const MAX_RESPONSE_BYTES = 64 * 1024;

/**
 * No price table exists in the repo for the Anthropic API, so the upper limit is a fixed price, never a lookup by model name.
 * Derivation: the highest base price on the live pricing page (2026-12-25) is Claude Opus 4.1 and Opus 4 (retired but
 * still sold on some clouds) at 15 USD input and 75 USD output per million tokens; the current top models are lower
 * (Fable 5: 10 and 50). The request sets no `inference_geo` and no fast mode (the only multipliers on that page), uses
 * no cache and no tools. A different model of the evaluate role is therefore always at or below this price.
 */
export const INPUT_USD_PER_TOKEN = 15 / 1_000_000;
export const OUTPUT_USD_PER_TOKEN = 75 / 1_000_000;
/** Tokens of framing the API adds that are not in our bytes (role markers). */
export const INPUT_OVERHEAD_TOKENS = 256;

/**
 * The most this request can cost. Input tokens are bounded by the UTF-8 bytes of what is sent (no token is shorter than a
 * byte), whichever tokenizer the model has; output tokens by `max_tokens`.
 */
export function upperBoundUsd(req: { system: string; prompt: string }): number {
  const inputTokens = bytes(req.system) + bytes(req.prompt) + INPUT_OVERHEAD_TOKENS;
  return inputTokens * INPUT_USD_PER_TOKEN + MAX_OUTPUT_TOKENS * OUTPUT_USD_PER_TOKEN;
}

export type Usage = { inputTokens: number; outputTokens: number };

/** Cost of a known usage at the fixed (upper) prices. */
export const usageUsd = (u: Usage): number => u.inputTokens * INPUT_USD_PER_TOKEN + u.outputTokens * OUTPUT_USD_PER_TOKEN;

/** What the driver hands to the call: the run that the budget gate reserved. The call refuses to start without it (lessons O and V). */
export type Grant = { readonly runId: number; readonly reservedUsd: number };

export type ModelCallKind = "http" | "timeout" | "network" | "too-large" | "bad-answer" | "refused" | "truncated" | "no-grant";

/** Fixed messages: no key, no header, no answer body, no ticket text. `status` is the HTTP status when there was one. */
export class ModelCallError extends IntakeError {
  readonly kind: ModelCallKind;
  readonly status: number | undefined;
  constructor(kind: ModelCallKind, status?: number) {
    super("READINESS_LLM_FAILED", `the readiness model call failed (${kind}${status === undefined ? "" : ` ${status}`})`);
    this.name = "ModelCallError";
    this.kind = kind;
    this.status = status;
  }
}

export type ModelAnswer = { text: string; usage?: Usage };

/** A model that can judge a ticket: what it may cost at most, and how to ask it once, given the reservation. */
export type ReadinessModel = {
  upperBoundUsd: (req: { system: string; prompt: string }) => number;
  /** `signal` aborts the request (the task lock was lost). */
  call: (req: { system: string; prompt: string }, grant: Grant, signal?: AbortSignal) => Promise<ModelAnswer>;
};

export type AnthropicOptions = {
  apiKey: string;
  model: string;
  /** Injected for tests (they map the URL to a local server). Never given a different URL by production code. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
};

const MODEL_NAME = /^claude-[a-z0-9][a-z0-9.-]{0,62}$/;
/**
 * Models that accept `output_config.effort` (docs: effort page and the migration guides): Opus 4.5 and later, Sonnet 4.6 and
 * later, Haiku 5.x, Fable, Mythos. Haiku 4.5, Sonnet 4.5 and older answer 400, so they are a config error at the start.
 */
const EFFORT_MODELS = /^claude-(?:opus-(?:4-[5-9]|[5-9])|sonnet-(?:4-[6-9]|[5-9])|haiku-[5-9]|fable-|mythos-)/;
const unavailable = (why: string): IntakeError => new IntakeError("READINESS_UNAVAILABLE", `the readiness check cannot run: ${why}`);

const RESPONSE_SCHEMA = {
  type: "object",
  required: ["content", "stop_reason"],
  properties: {
    stop_reason: { type: ["string", "null"] },
    content: { type: "array", maxItems: 64, items: { type: "object", required: ["type"], properties: { type: { type: "string" }, text: { type: "string" } } } },
    usage: {
      type: "object",
      properties: { input_tokens: { type: "integer", minimum: 0, maximum: 100_000_000 }, output_tokens: { type: "integer", minimum: 0, maximum: 100_000_000 } },
    },
  },
} as const;
const validateResponse = new Ajv({ strict: true, allErrors: false }).compile(RESPONSE_SCHEMA);

/** Exactly the first `max` bytes plus a flag, however the chunks arrive (lesson AC). Stops reading at the cap. */
export async function readCapped(body: ReadableStream<Uint8Array> | null, max: number): Promise<{ bytes: Uint8Array; over: boolean }> {
  if (body === null) return { bytes: new Uint8Array(0), over: false };
  const reader = body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = max - total;
    if (value.byteLength > room) {
      if (room > 0) parts.push(value.subarray(0, room));
      total += Math.max(room, 0);
      await reader.cancel().catch(() => undefined);
      return { bytes: Buffer.concat(parts), over: true };
    }
    parts.push(value);
    total += value.byteLength;
  }
  return { bytes: Buffer.concat(parts), over: false };
}

function readAnswer(raw: Uint8Array): ModelAnswer {
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch {
    throw new ModelCallError("bad-answer");
  }
  if (!validateResponse(data)) throw new ModelCallError("bad-answer");
  const r = data as { stop_reason: string | null; content: { type: string; text?: string }[]; usage?: { input_tokens?: number; output_tokens?: number } };
  // Thinking or other blocks may come first: pick by type, never by position. Anything but a normal end is not an answer.
  if (r.stop_reason === "refusal") throw new ModelCallError("refused");
  if (r.stop_reason === "max_tokens") throw new ModelCallError("truncated");
  if (r.stop_reason !== "end_turn" && r.stop_reason !== "stop_sequence") throw new ModelCallError("bad-answer");
  const blocks = r.content.filter((b) => b.type === "text" && typeof b.text === "string");
  if (blocks.length !== 1) throw new ModelCallError("bad-answer");
  const u = r.usage;
  const usage = u !== undefined && typeof u.input_tokens === "number" && typeof u.output_tokens === "number" ? { inputTokens: u.input_tokens, outputTokens: u.output_tokens } : undefined;
  return { text: blocks[0]!.text as string, ...(usage === undefined ? {} : { usage }) };
}

/**
 * The answer format as the API accepts it (GA, no beta header): the keywords the API does not enforce (lengths, item counts)
 * are left out; `askReadiness` checks them with the full schema in llm.ts, as strictly as before.
 */
export const API_ANSWER_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "questions"],
  properties: { verdict: { enum: ["ready", "needs-clarification"] }, questions: { type: "array", items: { type: "string" } } },
} as const;

/** The request body: no tools, no files, no system text but ours, one user turn. Exported for the test that pins its shape. */
export function requestBody(model: string, req: { system: string; prompt: string }): string {
  return JSON.stringify({
    model, max_tokens: MAX_OUTPUT_TOKENS, system: req.system, messages: [{ role: "user", content: req.prompt }],
    output_config: { effort: EFFORT, format: { type: "json_schema", schema: API_ANSWER_SCHEMA } },
  });
}

/**
 * The production readiness model. Config errors (READINESS_UNAVAILABLE) throw HERE, at construction, never at the first ticket.
 * The key is held in the closure: it appears in no error, no log and no event (the headers are built per call and dropped).
 */
export function createAnthropicReadiness(o: AnthropicOptions): ReadinessModel {
  if (typeof o.apiKey !== "string" || o.apiKey.length < 8 || /[\s\u0000-\u001f\u007f]/.test(o.apiKey)) throw unavailable(`${KEY_ENV_NAME} is not set or not a key`);
  if (typeof o.model !== "string" || !MODEL_NAME.test(o.model)) throw unavailable("the model of the evaluate role is not an API model id (a CLI alias such as `opus` is not one)");
  if (!EFFORT_MODELS.test(o.model)) throw unavailable("the model of the evaluate role does not support the effort setting (use Opus 4.5 or later, Sonnet 4.6 or later, Haiku 5.x, Fable or Mythos)");
  const key = o.apiKey;
  const model = o.model;
  const doFetch = o.fetchImpl ?? fetch;
  const timeoutMs = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cap = o.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || !Number.isInteger(cap) || cap < 1) throw unavailable("the time limit or the size limit is not valid");
  return {
    upperBoundUsd,
    async call(req, grant, outer) {
      // The grant is the reservation of the budget gate. Without a usable one nothing is sent.
      if (grant === undefined || !Number.isInteger(grant.runId) || !(grant.reservedUsd >= upperBoundUsd(req))) throw new ModelCallError("no-grant");
      const timer = AbortSignal.timeout(timeoutMs);
      const signal = outer === undefined ? timer : AbortSignal.any([timer, outer]);
      let res: Response;
      try {
        res = await doFetch(ANTHROPIC_ENDPOINT, {
          method: "POST",
          redirect: "error",
          signal,
          headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION },
          body: requestBody(model, req),
        });
      } catch {
        throw new ModelCallError(timer.aborted ? "timeout" : "network");
      }
      try {
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          throw new ModelCallError("http", res.status);
        }
        const declared = Number(res.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > cap) {
          await res.body?.cancel().catch(() => undefined);
          throw new ModelCallError("too-large");
        }
        const got = await readCapped(res.body, cap);
        if (got.over) throw new ModelCallError("too-large");
        return readAnswer(got.bytes);
      } catch (e) {
        if (e instanceof ModelCallError) throw e;
        throw new ModelCallError(timer.aborted ? "timeout" : "network");
      }
    },
  };
}

/** `ReadinessLlm` for code that has only text: the model call wrapped with a grant. */
export const asLlm = (model: ReadinessModel, grant: Grant): ReadinessLlm => async (req) => (await model.call(req, grant)).text;

export type EvaluateAgent = { runtime: string; model: string } | undefined;

/**
 * Model and key are those of the `evaluate` role (decision of #167: no new config field). Throws READINESS_UNAVAILABLE for a
 * missing role, a runtime without this API, a model name that is not an API id, or no key: all at the start of `kiln start`.
 * `env` is the engine's own explicit list of names and values, never `process.env` spread.
 */
export function readinessFromConfig(evaluate: EvaluateAgent, env: Readonly<Record<string, string | undefined>>, fetchImpl?: typeof fetch): ReadinessModel {
  if (evaluate === undefined) throw unavailable("the project has no `agents.evaluate`");
  if (evaluate.runtime !== "claude") throw unavailable(`the evaluate runtime \`${evaluate.runtime}\` has no model API that the engine can call`);
  return createAnthropicReadiness({ apiKey: env[KEY_ENV_NAME] ?? "", model: evaluate.model, ...(fetchImpl === undefined ? {} : { fetchImpl }) });
}
