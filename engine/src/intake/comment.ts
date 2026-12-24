import { createHash } from "node:crypto";
import { sanitize } from "../context/fence.ts";
import { redact } from "../workspace/env.ts";
import { MAX_AC_ITEMS, MAX_AC_ITEM_CHARS } from "./text.ts";
import { MAX_QUESTION_CHARS } from "./llm.ts";
import type { Reason } from "./types.ts";

/** First line of an intake comment, with a hash of the rest: the same text is posted once (the adapter looks for it), another text is a new comment. */
export const INTAKE_COMMENT_MARKER = /^<!-- kiln:intake [0-9a-f]{16} -->$/;
export const MAX_INTAKE_COMMENT_CHARS = 4_000;
const ZWSP = "\u200b";

/**
 * Text of ticket or model origin, made safe for a public comment: one line, no hidden or control characters, no secret
 * of the engine (L110: the caller passes every secret it holds), no `@name` that notifies a stranger, no autolink and
 * no markdown link or image, no HTML. Cut at `max` characters.
 */
export function neutralize(text: string, secrets: readonly string[], max: number): string {
  const one = redact(sanitize(text), secrets).replace(/\s+/g, " ").trim();
  const safe = one
    .replace(/@/g, `@${ZWSP}`)
    .replace(/:\/\//g, `:${ZWSP}//`)
    .replace(/\]\(/g, `]${ZWSP}(`)
    .replace(/!\[/g, `!${ZWSP}[`)
    .replace(/</g, "&lt;")
    .replace(/`/g, "'");
  const chars = Array.from(safe);
  return chars.length > max ? `${chars.slice(0, max).join("")}...` : safe;
}

const TEXT: Record<Reason["code"], string> = {
  "ticket-too-large": "The ticket is too long for Kiln to read. Please shorten it or split it into smaller tickets.",
  untrusted: "Kiln only works on tickets whose current text was written, or approved with the ready label, by a person with write access to the repository. A maintainer should read the ticket as it is now and set the ready label again (or edit it as a maintainer).",
  "missing-title": "The ticket has no readable title. Please give it one.",
  "missing-ac": "The ticket has no acceptance criteria that can be checked. Please add a section titled \"Acceptance criteria\" with one checkable statement per bullet (for example Given/When/Then).",
  "ac-too-large": `There are too many acceptance criteria, or one is too long (at most ${MAX_AC_ITEMS} criteria of ${MAX_AC_ITEM_CHARS} characters). Please split the ticket.`,
  "instruction-path": "This work has to be done by a person. The ticket names a file that agent tools load on their own (such as `.mcp.json`, `AGENTS.md`, `CLAUDE.md` or files under `.agents`, `.claude` or `.codex`), and Kiln may not change those files.",
  "high-risk": "The ticket touches a high-risk area (authentication, migrations, payments and similar), and the label that allows Kiln to work on such tickets is not set. A person can add it after review.",
  "invalid-depends-on": "A dependency is not written as `#<ticket number>` of this project, or a ticket depends on itself. Please write `Depends on: #12, #15`.",
  "invalid-type": "The `type:` labels are not clear: use at most one of feature, bugfix, test-only, dep-patch, refactor, docs or chore.",
  unclear: "A check of the ticket found questions that must be answered before work can start:",
};

/**
 * The tracker comment for a ticket that is not ready. The engine's own text comes first; ticket-derived and model-derived
 * text (paths, dependency tokens, questions) comes after and is neutralized. Every part has its own size cap.
 */
export function clarificationComment(reasons: readonly Reason[], questions: readonly string[], secrets: readonly string[]): string {
  const lines: string[] = ["Kiln cannot start this ticket yet:", ""];
  for (const r of reasons) {
    lines.push(`- ${TEXT[r.code]}`);
    if (r.detail !== undefined && r.code !== "unclear") lines.push(`  - Found: \`${neutralize(r.detail, secrets, 200)}\``);
  }
  const qs = questions.map((q) => neutralize(q, secrets, MAX_QUESTION_CHARS)).filter((q) => q !== "");
  for (const q of qs) lines.push(`  - ${q}`);
  lines.push("", "Edit the ticket to answer; Kiln reads it again after an edit.");
  const body = lines.join("\n");
  const cut = Array.from(body).length > MAX_INTAKE_COMMENT_CHARS ? `${Array.from(body).slice(0, MAX_INTAKE_COMMENT_CHARS).join("")}...` : body;
  return `<!-- kiln:intake ${createHash("sha256").update(cut).digest("hex").slice(0, 16)} -->\n${cut}`;
}
