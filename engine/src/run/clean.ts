import { makeRedactor } from "../adapters/agent/index.ts";
import { cleanText } from "../state/decide.ts";
import type { RunDeps } from "./types.ts";

/**
 * The ONE way untrusted text (agent, evaluator, verify output, an error message) becomes text the engine stores or shows:
 * sanitize (invisible characters out), THEN redact (so a secret split by a zero-width character is found), THEN cut to
 * `maxBytes` UTF-8 bytes. Redacting first leaves four characters of such a secret. `oneLine` also folds white space.
 * A ratchet (test/ratchet/clean-text.test.ts) forbids calling `redact(` and `sanitize(` one by one in run/.
 */
export function cleanFor(d: Pick<RunDeps, "agentEnv">, text: string, maxBytes: number, oneLine = false): string {
  const out = cleanText(text, makeRedactor(d.agentEnv), maxBytes);
  return oneLine ? out.replace(/\s+/g, " ").trim() : out;
}

/** For text that holds no secret by construction (a person's name in a pause file): sanitized and cut, nothing to redact. */
export const cleanPlain = (text: string, maxBytes: number): string => cleanText(text, (t) => t, maxBytes);
