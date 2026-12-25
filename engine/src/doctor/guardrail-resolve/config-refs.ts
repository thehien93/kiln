import { parseUntrusted } from "../../contract/parse.ts";

// Formats read here: JSON (comments and trailing commas allowed, as tsconfig and .eslintrc do), YAML, and dot-files without
// an extension (JSON first, then YAML). Only the keys below name a tool plugin, preset or setup file. `include`, `files`
// and `paths` are not followed: they name product code, not the grader.
export const CONFIG_KEYS: ReadonlySet<string> = new Set([
  "extends", "plugins", "preset", "presets", "parser", "resolver", "reporters", "runner", "testEnvironment", "testRunner",
  "setupFiles", "setupFilesAfterEnv", "globalSetup", "globalTeardown", "transform", "snapshotResolver", "watchPlugins",
  "processors", "formatter",
]);
const MAX_NODES = 20_000;
const MAX_NAMES = 2_000;

/** Removes `//` and block comments and trailing commas outside strings. Linear. An unterminated string or comment is left for the parser to refuse. */
export function stripJsonc(text: string): string {
  const out: string[] = [];
  let lastSignificant = -1; // index in `out` of the last kept non-space piece
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out.push(text.slice(i, j + 1));
      lastSignificant = out.length - 1;
      i = j;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out.push("\n");
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 1;
      out.push(" ");
    } else if ((c === "}" || c === "]") && lastSignificant >= 0 && out[lastSignificant] === ",") {
      out[lastSignificant] = " ";
      out.push(c);
      lastSignificant = out.length - 1;
    } else {
      out.push(c);
      if (c !== " " && c !== "\n" && c !== "\t" && c !== "\r") lastSignificant = out.length - 1;
    }
  }
  return out.join("");
}

const baseName = (p: string): string => p.slice(p.lastIndexOf("/") + 1);

/** Parses a JSON or YAML config. Throws ContractError when it cannot be read. */
export function parseConfig(path: string, text: string, maxBytes: number): unknown {
  const name = baseName(path).toLowerCase();
  if (/\.ya?ml$/.test(name)) return parseUntrusted(text, "yaml", maxBytes);
  const json = (): unknown => parseUntrusted(stripJsonc(text), "json", maxBytes);
  if (/\.json[c5]?$/.test(name)) return json();
  try {
    return json();
  } catch {
    return parseUntrusted(text, "yaml", maxBytes);
  }
}

function collectStrings(root: unknown, out: string[]): void {
  const stack: unknown[] = [root];
  let seen = 0;
  while (stack.length > 0 && seen++ < MAX_NODES && out.length < MAX_NAMES) {
    const v = stack.pop();
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) stack.push(...v);
    else if (typeof v === "object" && v !== null) for (const [k, x] of Object.entries(v)) (out.push(k), stack.push(x));
  }
}

/** The strings under the tool keys, at any depth, in a bounded walk. */
export function configNames(doc: unknown): string[] {
  const out: string[] = [];
  const stack: unknown[] = [doc];
  let seen = 0;
  while (stack.length > 0 && seen++ < MAX_NODES && out.length < MAX_NAMES) {
    const v = stack.pop();
    if (Array.isArray(v)) stack.push(...v);
    else if (typeof v === "object" && v !== null) {
      for (const [k, x] of Object.entries(v)) {
        if (CONFIG_KEYS.has(k)) collectStrings(x, out);
        else stack.push(x);
      }
    }
  }
  return out;
}

/** The package names a tool config string can mean: itself, and the long forms ESLint, Babel and Stylelint add (`acme` is `eslint-config-acme`). */
export function packageCandidates(spec: string): string[] {
  const s = spec.replace(/^plugin:/, "");
  const parts = s.split("/");
  const scoped = s.startsWith("@");
  const pkg = scoped ? parts.slice(0, 2).join("/") : (parts[0] as string);
  if (pkg === "" || pkg.includes(" ")) return [];
  const prefixes = ["eslint-config-", "eslint-plugin-", "babel-preset-", "babel-plugin-", "stylelint-config-"];
  if (!scoped) return [pkg, ...prefixes.map((p) => `${p}${pkg}`)];
  const [scope, name] = [parts[0] as string, parts[1]];
  if (name === undefined || name === "") return [pkg, `${scope}/eslint-config`, `${scope}/eslint-plugin`];
  return [pkg, ...prefixes.map((p) => `${scope}/${p}${name}`)];
}
