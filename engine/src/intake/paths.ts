import { textViews } from "./render.ts";
import type { Views } from "./render.ts";
import { AGENT_INSTRUCTION_GLOBS, compileGlobSet, matchGuardrail } from "../guardrails/index.ts";

const SET = compileGlobSet(AGENT_INSTRUCTION_GLOBS);

export const UNRESOLVABLE = "(text that cannot be resolved)";
// Characters that end a path in prose or markup. `.`, `/`, `-`, `_`, `*` and `~` stay: they are part of paths.
const DELIMITERS = /[\s`'"()[\]{}<>,;|=:@!?#^$&+]+/u;

/** Percent escapes, up to three layers deep (`%252e`). A broken escape leaves the token as it was. */
function decoded(token: string): string {
  let t = token;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(t);
      if (next === t) break;
      t = next;
    } catch {
      break;
    }
  }
  return t;
}

/**
 * A path as the file system would resolve it, lexically: `\` is `/`, `.` and empty segments go, `a/../b` is `b`, a
 * `..` that leaves the root is dropped (the ticket still names that file), a leading `/` or `~` is dropped.
 */
export function resolveLexically(path: string): string {
  const out: string[] = [];
  for (const seg of path.replace(/\\/g, "/").replace(/^[/~]+/, "").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  // Resolution can bring a `~` to the front (`.\~x` is `./~x`): drop it again, matchGuardrail refuses such a path.
  return out.join("/").replace(/^[/~]+/, "");
}

function forms(token: string): string[] {
  const trimmed = token.replace(/[.\u3002]+$/u, "");
  const raw = [token, trimmed, decoded(token), decoded(trimmed)];
  return [...new Set(raw.flatMap((t) => [t.normalize("NFC"), t.normalize("NFKC")]))];
}

/**
 * Every place in the text that names a file of AGENT_INSTRUCTION_GLOBS. A regular expression cannot tell "edit X" from
 * "do not touch X", so ANY mention stops the ticket: the engine fails closed and a person decides (spec 3, H8a). The
 * whole raw text is read, hidden `<!-- -->` comments included. Case-insensitive; `./`, `..`, `\`, `%2e`, a leading `/`
 * or `~`, `%2e` and `&#46;` spellings, emphasis, escapes and tags (renderedView), fullwidth forms and a trailing full stop are resolved first. resolveLexically leaves nothing for matchGuardrail to refuse; if it ever throws, the ContractError reaches the caller and the ticket is not ready either.
 */
export function findInstructionPaths(rawText: string, max = 5, computed?: Views): string[] {
  const found: string[] = [];
  const { views, settled } = computed ?? textViews(rawText);
  // A text that still changes after the last round cannot be judged: the gate refuses it.
  if (!settled) return [UNRESOLVABLE];
  for (const token of new Set(views.flatMap((v) => v.split(DELIMITERS)))) {
    if (token === "") continue;
    for (const form of forms(token)) {
      const resolved = resolveLexically(form);
      if (resolved !== "" && matchGuardrail(SET, resolved) !== undefined) {
        found.push(resolved.slice(0, 80));
        break;
      }
    }
    if (found.length >= max) break;
  }
  return [...new Set(found)];
}
