import { posix } from "node:path";
import { matchGuardrail } from "./match.ts";
import type { GlobSet } from "./match.ts";

/**
 * Policy for `@path` imports (spike gap 1). Claude loads any file a CLAUDE.md imports, so an import target
 * outside the guarded set would be an instruction channel that an agent can edit in run N and the next run
 * loads. Rule: every import in a guarded Markdown file must resolve, inside the repo, to a file that is itself
 * guarded (`CLAUDE.md` -> `@AGENTS.md` is fine). Anything else is a violation, and the caller (intake gate,
 * `kiln doctor`, the pre-spawn scan) treats it as a guardrail change: tier high, no silent pass.
 * Guarded targets are Markdown files too, so their own imports are checked the same way and the chain stays closed.
 * Over-flagging is accepted: text that merely looks like an import (`@scope/pkg` in prose) is reported.
 */
export type ImportViolation = { file: string; target: string; reason: "outside_repo" | "not_guarded" };

const FENCE = /^\s*(```|~~~)/;

/** Raw `@...` tokens outside fenced code blocks and inline code. A token starts at line start or after whitespace or `(`. */
export function importTokens(text: string): string[] {
  const out: string[] = [];
  let inFence = false;
  for (const line of text.split("\n")) {
    if (FENCE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const noCode = line.replace(/`[^`]*`/g, " ");
    for (const m of noCode.matchAll(/(?:^|[\s(])@([^\s)\]>"']+)/g)) {
      const token = (m[1] as string).replace(/[.,;:!?]+$/, "");
      if (token !== "") out.push(token);
    }
  }
  return out;
}

/** Violations among the imports of one file. `file` is repo-relative; targets resolve against its directory. */
export function checkImports(file: string, text: string, guard: GlobSet): ImportViolation[] {
  const dir = posix.dirname(file);
  const out: ImportViolation[] = [];
  for (const target of importTokens(text)) {
    if (target.startsWith("~") || target.startsWith("/") || target.includes("\\") || target.includes("\0")) {
      out.push({ file, target, reason: "outside_repo" });
      continue;
    }
    const resolved = posix.normalize(posix.join(dir, target));
    if (resolved === ".." || resolved.startsWith("../")) {
      out.push({ file, target, reason: "outside_repo" });
    } else if (matchGuardrail(guard, resolved) === undefined) {
      out.push({ file, target, reason: "not_guarded" });
    }
  }
  return out;
}
