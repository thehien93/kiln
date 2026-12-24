import { sanitize } from "../context/fence.ts";
import { AGENT_INSTRUCTION_GLOBS, compileGlobSet, matchGuardrail } from "../guardrails/index.ts";

const SET = compileGlobSet(AGENT_INSTRUCTION_GLOBS);

// Characters that end a path in prose or markup. `.`, `/`, `-`, `_`, `*` and `~` stay: they are part of paths.
const DELIMITERS = /[\s`'"()[\]{}<>,;|=:@!?#^$&+]+/u;
// Only `&period;` needs a name: `&` splits tokens, so a separator spelled as an entity leaves the file name as a token of its own.
const ENTITY = /&(?:#x([0-9a-f]{1,6})|#([0-9]{1,7})|(period));/gi;
const NAMED: Record<string, string> = { period: "." };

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

/** HTML character references that spell a path character, which a renderer shows as that character. */
function unescapeEntities(text: string): string {
  return text.replace(ENTITY, (_m, hex: string | undefined, dec: string | undefined, name: string | undefined) => {
    if (name !== undefined) return NAMED[name.toLowerCase()] ?? "";
    const code = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? "", 10);
    return code >= 0x20 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}

const TAG = /<\/?[A-Za-z][^<>]*>/g;

/**
 * The text as a renderer shows it, near enough: HTML tags gone, emphasis marks (`*`, `_`, `~`), code marks and every
 * backslash gone. It is only ever searched, never shown: `**AGENTS.md**`, `.mcp.\json` and `.mcp.<b>json</b>` all read `AGENTS.md` or `.mcp.json`.
 */
export function renderedView(text: string): string {
  return text.replace(TAG, "").replace(/[\\*_~`]/g, "");
}

/** Every reading of a ticket text that a guard must search: as written, with character references resolved, and each of those as rendered. */
export function textViews(rawText: string): string[] {
  const text = sanitize(rawText);
  const plain = unescapeEntities(text);
  return [...new Set([text, plain, renderedView(text), renderedView(plain)])];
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
  return out.join("/");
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
export function findInstructionPaths(rawText: string, max = 5): string[] {
  const found: string[] = [];
  for (const token of new Set(textViews(rawText).flatMap((v) => v.split(DELIMITERS)))) {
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
