import { makeRedactor } from "../adapters/agent/redact.ts";
import { PrError } from "./errors.ts";

// Characters that hide or reorder text: zero-width, bidi controls, word joiner, BOM, soft hyphen, tag characters.
const HIDDEN_RE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;
// C0/C1 controls except tab and newline.
const CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g;
// A closing keyword closes something only when a reference follows it: `#1` (already turned full-width below), `GH-1`, a URL, `owner/repo#1`.
const KEYWORD_RE = /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b(?=[:\s]*(?:\uFF03|GH-|https?:|[\w.-]+\/[\w.-]+\uFF03))/gi;

/**
 * Makes text from an agent or a ticket harmless on GitHub. What it does, in order:
 * hidden and control characters go (they hide content, L67), `@name` and `#123` get a full-width sign so
 * nothing is mentioned or linked, and a closing keyword is bracketed so `closes #1` cannot close anything.
 * Callers still show the result inside a code span or fence: this is the second layer, not the only one.
 */
export function defang(text: string): string {
  return text
    .normalize("NFC")
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(HIDDEN_RE, "")
    .replace(CONTROL_RE, "\uFFFD")
    .replace(/@(?=[A-Za-z0-9_])/g, "\uFF20")
    .replace(/#(?=[0-9])/g, "\uFF03")
    .replace(KEYWORD_RE, "[$1]");
}

/** Cuts to at most `max` UTF-8 bytes at a code point boundary and says how much was cut. */
export function cutBytes(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text;
  const note = "\n[cut]";
  const room = Math.max(0, max - Buffer.byteLength(note));
  let out = "";
  let used = 0;
  for (const ch of text) {
    const n = Buffer.byteLength(ch);
    if (used + n > room) break;
    out += ch;
    used += n;
  }
  return out + note;
}

function longestRun(text: string, ch: string): number {
  let best = 0;
  let run = 0;
  for (const c of text) {
    run = c === ch ? run + 1 : 0;
    if (run > best) best = run;
  }
  return best;
}

/** One line of untrusted text as a code span, with a fence longer than any backtick run inside. */
export function codeSpan(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const fence = "`".repeat(longestRun(flat, "`") + 1);
  return `${fence} ${flat} ${fence}`;
}

/** Untrusted text of several lines as a fenced block: no markup inside it is read. */
export function codeBlock(text: string): string {
  const fence = "`".repeat(Math.max(3, longestRun(text, "`") + 1));
  return `${fence}text\n${text}\n${fence}`;
}

const RULES: readonly (readonly [string, RegExp])[] = [
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/],
  ["aws-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["private-key", /-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----/],
  ["slack-token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["model-key", /\bsk-[A-Za-z0-9_-]{20,}/],
  ["jwt", /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["bearer", /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/i],
  ["assigned-secret", /\b(?:api[_-]?key|secret|token|passw(?:or)?d)\b["']?\s*[:=]\s*["']?[A-Za-z0-9/+_.=-]{16,}/i],
];

/** Names of the rules that match, never the matched text. `known` are secrets the caller holds (env values). */
export function secretRules(text: string, known: readonly string[] = []): string[] {
  const hits = RULES.filter(([, re]) => re.test(text)).map(([name]) => name);
  if (known.length > 0) {
    const env = Object.fromEntries(known.map((v, i) => [`SECRET_${i}`, v]));
    if (makeRedactor(env)(text) !== text) hits.push("known-secret");
  }
  return hits;
}

export function assertNoSecrets(text: string, known: readonly string[] = []): void {
  const hits = secretRules(text, known);
  if (hits.length > 0) throw new PrError("SECRET_IN_BODY", `the pull request text holds a secret (${hits.join(", ")})`);
}
