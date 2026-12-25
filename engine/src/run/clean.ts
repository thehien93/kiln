import { makeRedactor } from "../adapters/agent/index.ts";
import { cleanText, fenceClean, joinClean, say, word } from "../state/clean.ts";
import type { CleanText } from "../state/clean.ts";
import type { RunDeps } from "./types.ts";

export { fenceClean, joinClean, say, word };
export type { CleanText };

/** Clean lines, one per line. */
export const linesOf = (parts: readonly CleanText[]): CleanText => joinClean(parts, say`\n`);

/** The redactor of this task's agent environment. The only place run/ asks for one: everything else cleans through `cleanFor`. */
export const redactorOf = (agentEnv: Readonly<Record<string, string>>): ((text: string) => string) => makeRedactor(agentEnv);

/**
 * The ONE way untrusted text (agent, evaluator, verify output, an error message) becomes text the engine stores or shows:
 * sanitize, THEN redact, THEN cut to `maxBytes` UTF-8 bytes (`cleanText`). `oneLine` also folds white space.
 */
export function cleanFor(d: Pick<RunDeps, "agentEnv">, text: string, maxBytes: number, oneLine = false): CleanText {
  const out = cleanText(text, redactorOf(d.agentEnv), maxBytes);
  return oneLine ? cleanText(out.replace(/\s+/g, " ").trim(), (t) => t, maxBytes) : out;
}

/** For text that holds no secret by construction (a person's name in a pause file): sanitized and cut, nothing to redact. */
export const cleanPlain = (text: string, maxBytes: number): CleanText => cleanText(text, (t) => t, maxBytes);
