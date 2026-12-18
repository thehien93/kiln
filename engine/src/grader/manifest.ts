import { isDeepStrictEqual } from "node:util";
import { parse, stringify } from "yaml";
import { GraderError } from "./errors.ts";

type Obj = Record<string, unknown>;
export type ManifestKind = "json" | "yaml";

const MERGE_NAMES = ["package.json", "composer.json", "pnpm-workspace.yaml"];
// Manifests the kit cannot split per field yet (spec 7.3: a format the kit does not support is base's whole).
// Python, Ruby, Go, Rust, Java and package.yaml/json5 are base-whole for now; a per-field merge for them is future work.
const BASE_WHOLE_NAMES: readonly RegExp[] = [
  /^package\.(yaml|yml|json5)$/, /^pyproject\.toml$/, /^setup\.(py|cfg)$/, /^pipfile$/, /^gemfile$/, /^go\.mod$/,
  /^cargo\.toml$/, /^pom\.xml$/, /^(build|settings)\.gradle/,
];

/**
 * How a file name is treated when it is not guarded by a glob. `merge`: the exact names the kit merges per field.
 * `base-whole`: a case variant of those (a case-insensitive filesystem reads it as the same file) or a manifest of a
 * format the kit cannot split. Anything else is not a manifest.
 */
export function manifestRule(name: string): "merge" | "base-whole" | undefined {
  if (Object.hasOwn(MANIFEST_KINDS, name)) return "merge";
  const lower = name.toLowerCase();
  return MERGE_NAMES.includes(lower) || BASE_WHOLE_NAMES.some((re) => re.test(lower)) ? "base-whole" : undefined;
}

/** Manifests merged per field (spec 7.3), by base name. */
export const MANIFEST_KINDS: Readonly<Record<string, ManifestKind>> = Object.freeze({
  "package.json": "json",
  "composer.json": "json",
  "pnpm-workspace.yaml": "yaml",
});

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Does a JSON text (already known to parse) name the same key twice in one object? `JSON.parse` keeps the last one,
 * but another reader may keep the first, so such a file is never taken as it is. Keys are compared after decoding
 * escapes (`"\u0073cripts"` is `"scripts"`).
 */
export function hasDuplicateKeys(text: string): boolean {
  const stack: { keys: Set<string> | null; atKey: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const top = stack.at(-1);
    if (c === "{") stack.push({ keys: new Set(), atKey: true });
    else if (c === "[") stack.push({ keys: null, atKey: false });
    else if (c === "}" || c === "]") stack.pop();
    else if (c === ":" && top) top.atKey = false;
    else if (c === "," && top) top.atKey = top.keys !== null;
    else if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      if (top?.keys && top.atKey) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (top.keys.has(key)) return true;
        top.keys.add(key);
      }
      i = j;
    }
  }
  return false;
}

function parseDoc(kind: ManifestKind, bytes: Uint8Array): Obj | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (kind === "json" && hasDuplicateKeys(text)) return undefined;
    const doc: unknown = kind === "json" ? JSON.parse(text) : parse(text);
    return isObj(doc) ? doc : undefined;
  } catch {
    return undefined;
  }
}

function segments(field: string): string[] {
  const segs = field.split(".");
  if (segs.some((s) => s === "" || s === "__proto__")) throw new GraderError("invalid_path", `bad manifest field: ${field}`);
  return segs;
}

function get(doc: Obj, segs: readonly string[]): { found: boolean; value?: unknown } {
  let node: unknown = doc;
  for (const s of segs) {
    if (!isObj(node) || !Object.hasOwn(node, s)) return { found: false };
    node = node[s];
  }
  return { found: true, value: node };
}

function put(doc: Obj, segs: readonly string[], value: unknown): void {
  let node = doc;
  for (const s of segs.slice(0, -1)) {
    const next = Object.hasOwn(node, s) ? node[s] : undefined;
    if (isObj(next)) node = next;
    else {
      const fresh: Obj = {};
      Object.defineProperty(node, s, { value: fresh, enumerable: true, writable: true, configurable: true });
      node = fresh;
    }
  }
  Object.defineProperty(node, segs.at(-1)!, { value, enumerable: true, writable: true, configurable: true });
}

function remove(doc: Obj, segs: readonly string[]): void {
  let node: unknown = doc;
  for (const s of segs.slice(0, -1)) {
    if (!isObj(node) || !Object.hasOwn(node, s)) return;
    node = node[s];
  }
  if (isObj(node)) delete node[segs.at(-1)!];
}

export type Merged =
  /** Keep the head file as it is (the merge changed nothing of substance). */
  | { use: "head" }
  /** Keep the base file as it is. */
  | { use: "base" }
  | { use: "bytes"; bytes: Buffer }
  | { use: "none" };

/**
 * One manifest of the grader tree. Fields in `allowed` come from head, every other field from base; a manifest
 * absent at base keeps only the allowed fields. A manifest that cannot be split (not valid UTF-8, not parseable,
 * not a mapping, or a head that deleted it) is taken whole from base; with no base it is dropped.
 * `head` / `base` are the file bytes, undefined when the path is not a regular file there.
 */
export function mergeManifest(kind: ManifestKind, allowed: readonly string[], base: Uint8Array | undefined, head: Uint8Array | undefined): Merged {
  const wholeBase: Merged = base === undefined ? { use: "none" } : { use: "base" };
  if (head === undefined) return wholeBase;
  const headDoc = parseDoc(kind, head);
  if (headDoc === undefined) return wholeBase;
  let result: Obj;
  if (base === undefined) result = {};
  else {
    const baseDoc = parseDoc(kind, base);
    if (baseDoc === undefined) return wholeBase;
    result = structuredClone(baseDoc);
  }
  for (const field of allowed) {
    const segs = segments(field);
    const h = get(headDoc, segs);
    if (h.found) put(result, segs, structuredClone(h.value));
    else remove(result, segs);
  }
  if (isDeepStrictEqual(result, headDoc)) return { use: "head" };
  if (base !== undefined && isDeepStrictEqual(result, parseDoc(kind, base))) return { use: "base" };
  const text = kind === "json" ? `${JSON.stringify(result, null, 2)}\n` : stringify(result);
  return { use: "bytes", bytes: Buffer.from(text, "utf8") };
}
