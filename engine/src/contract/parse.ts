import { isAlias, isCollection, isMap, isScalar, isSeq, parseDocument, visit } from "yaml";
import type { Node } from "yaml";
import { ContractError } from "./errors.ts";

export const MAX_INPUT_BYTES = 256 * 1024;
export const MAX_DEPTH = 32;

export type Format = "yaml" | "json";
export type Input = string | Uint8Array;

function decode(input: Input, maxBytes: number): string {
  const size = typeof input === "string" ? Buffer.byteLength(input, "utf8") : input.byteLength;
  if (size > maxBytes) {
    throw new ContractError("too_large", [{ path: "", message: `input is ${size} bytes, limit is ${maxBytes}` }]);
  }
  if (typeof input === "string") return input;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(input);
  } catch {
    throw new ContractError("invalid_encoding", [{ path: "", message: "input is not valid UTF-8" }]);
  }
}

function pointer(path: readonly unknown[]): string {
  let out = "";
  for (const item of path) {
    if (isMap(item) || isSeq(item)) continue;
    if (isScalar(item)) out += `/${String(item.value)}`;
  }
  return out;
}

function lintTree(doc: ReturnType<typeof parseDocument>): void {
  let found: ContractError | undefined;
  const fail = (e: ContractError) => {
    found = e;
    return visit.BREAK;
  };
  visit(doc, {
    Alias: (_k, node, path) => fail(new ContractError("yaml_alias", [{ path: pointer(path), message: `aliases are not allowed (*${node.source})` }])),
    Node: (_k, node: Node, path) => {
      if (node.anchor !== undefined) {
        return fail(new ContractError("yaml_alias", [{ path: pointer(path), message: "anchors are not allowed" }]));
      }
      if (node.tag !== undefined && !node.tag.startsWith("tag:yaml.org,2002:")) {
        return fail(new ContractError("yaml_unsafe", [{ path: pointer(path), message: `custom tag ${node.tag} is not allowed` }]));
      }
      // Depth = maps and sequences on the way down, this node included (the top-level map is depth 1).
      const depth = path.filter(isCollection).length + (isCollection(node) ? 1 : 0);
      if (depth > MAX_DEPTH) {
        return fail(new ContractError("yaml_too_deep", [{ path: "", message: `nesting deeper than ${MAX_DEPTH}` }]));
      }
      return undefined;
    },
    Pair: (_k, pair, path) => {
      const key = pair.key;
      if (isAlias(key) || !isScalar(key) || typeof key.value !== "string") {
        return fail(new ContractError("yaml_unsafe", [{ path: pointer(path), message: "mapping keys must be plain strings" }]));
      }
      if (key.value === "__proto__") {
        return fail(new ContractError("yaml_unsafe", [{ path: pointer(path), message: "key __proto__ is not allowed" }]));
      }
      return undefined;
    },
  });
  if (found !== undefined) throw found;
}

function mapDocErrors(doc: ReturnType<typeof parseDocument>): ContractError | undefined {
  if (doc.errors.length === 0) return undefined;
  const issues = doc.errors.slice(0, 20).map((e) => ({
    path: e.linePos === undefined ? "" : `line ${e.linePos[0].line}:${e.linePos[0].col}`,
    message: e.message.split("\n")[0] ?? "invalid document",
  }));
  // The parser reports its own stack overflow on deeply nested input as an ordinary document error.
  if (doc.errors.some((e) => /call stack|stack overflow/i.test(e.message))) {
    return new ContractError("yaml_too_deep", [{ path: "", message: "nesting too deep to parse" }]);
  }
  const duplicate = doc.errors.some((e) => e.code === "DUPLICATE_KEY");
  return new ContractError(duplicate ? "duplicate_key" : "parse_error", issues);
}

/**
 * Hardened parse of untrusted text. JSON is parsed by the same YAML 1.2 parser so that
 * duplicate keys are rejected for both. Returns plain data (no aliases, no custom tags).
 */
export function parseUntrusted(input: Input, format: Format, maxBytes = MAX_INPUT_BYTES): unknown {
  const text = decode(input, maxBytes);
  if (format === "json" && !text.trimStart().startsWith("{")) {
    throw new ContractError("not_json", [{ path: "", message: "expected a JSON object" }]);
  }
  try {
    // YAML 1.2 accepts comments, single quotes, bare keys and trailing commas; agent output must be real JSON.
    if (format === "json") JSON.parse(text);
    const doc = parseDocument(text, { version: "1.2", uniqueKeys: true, merge: false, prettyErrors: false });
    const bad = mapDocErrors(doc);
    if (bad !== undefined) throw bad;
    // Unknown tags only produce a warning and fall back to a string; for untrusted input that is a refusal.
    const warning = doc.warnings[0];
    if (warning !== undefined) {
      throw new ContractError("yaml_unsafe", [{ path: "", message: warning.message.split("\n")[0] ?? "unsupported YAML feature" }]);
    }
    lintTree(doc);
    return doc.toJS({ maxAliasCount: 0 });
  } catch (err) {
    if (err instanceof ContractError) throw err;
    if (err instanceof RangeError) {
      throw new ContractError("yaml_too_deep", [{ path: "", message: "nesting too deep to parse" }]);
    }
    throw new ContractError("parse_error", [{ path: "", message: "document could not be parsed" }]);
  }
}
