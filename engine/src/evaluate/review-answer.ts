import { Ajv } from "ajv";
import { sanitize } from "../context/index.ts";
import { cutBytes } from "../pr/text.ts";
import { EvaluateFailure } from "./errors.ts";

export const MAX_OBJECTIONS = 10;
export const MAX_OBJECTION_CHARS = 400;
/** What one objection may weigh once cleaned: UTF-8 bytes, not characters (a character is up to 4 bytes). */
export const MAX_OBJECTION_BYTES = 400;
const MAX_ANSWER_CHARS = 64 * 1024;

/**
 * The answer of the contract review, given to the CLI as `--json-schema`. The rule "agree has no objections, object has at
 * least one" is checked in code (`parseReview`): conditional keywords are not safe to hand to a model's structured output.
 */
export const REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["decision", "objections"],
  properties: {
    decision: { enum: ["agree", "object"] },
    objections: { type: "array", maxItems: MAX_OBJECTIONS, items: { type: "string", minLength: 1, maxLength: MAX_OBJECTION_CHARS } },
  },
} as const;

const validate = new Ajv({ allErrors: true, strict: true }).compile(REVIEW_SCHEMA);

export type ReviewAnswer = { decision: "agree" | "object"; objections: string[] };

const bad = (why: string): EvaluateFailure => new EvaluateFailure("verdict_invalid", `the contract review was refused: ${why}`);

/**
 * The text the reviewer wrote becomes `agree` or `object` only when it is exactly the schema. Anything else, an empty answer
 * included, is `verdict_invalid` (infra): it is never read as an agreement. Each objection is cleaned (sanitize, then cut) on one line.
 * Order for each objection (L146): sanitize, then redact, then cut to MAX_OBJECTION_BYTES bytes (`cutBytes`, at a code point). `redact` was also applied where the whole text entered the engine (L116).
 */
export function parseReview(text: string, redact: (t: string) => string = (t) => t): ReviewAnswer {
  if (text.length > MAX_ANSWER_CHARS) throw bad("the answer is too long");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw bad("the answer is not JSON");
  }
  if (!validate(value)) throw bad(`the answer does not match the schema (${validate.errors?.[0]?.instancePath || "root"} ${validate.errors?.[0]?.message ?? ""})`.trim());
  const a = value as ReviewAnswer;
  if (a.decision === "agree" && a.objections.length > 0) throw bad("an agreement with objections");
  if (a.decision === "object" && a.objections.length === 0) throw bad("an objection without a reason");
  const objections = a.objections.map((o) => cutBytes(redact(sanitize(o)).replace(/\s+/g, " ").trim(), MAX_OBJECTION_BYTES).replace("\n[cut]", " [cut]"));
  if (a.decision === "object" && objections.some((o) => o === "")) throw bad("an objection with an empty reason");
  return { decision: a.decision, objections };
}
