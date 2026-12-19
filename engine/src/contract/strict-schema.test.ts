import assert from "node:assert/strict";
import { test } from "node:test";
import { readSchema } from "./index.ts";
import type { SchemaName } from "./index.ts";

/**
 * Schemas handed to agent CLIs must stay inside the strict structured-output subset.
 * Sources (checked 2026-12-03):
 *  - OpenAI Structured Outputs, "Supported schemas": https://developers.openai.com/api/docs/guides/structured-outputs
 *    root must be an object and not anyOf; all fields must be required; additionalProperties: false;
 *    optional values are emulated with a union with null; allOf, not, dependentRequired, dependentSchemas,
 *    if/then/else unsupported; at most 5000 properties and 10 levels of nesting.
 *  - codex exec --output-schema (same API constraint): https://learn.chatgpt.com/docs/non-interactive-mode
 *  - claude --json-schema validates draft-07 and accepts any valid schema:
 *    https://code.claude.com/docs/en/agent-sdk/structured-outputs ("schemas that declare a newer version are rejected").
 * We are stricter than the docs where a keyword's support is unclear: only the keywords below are allowed.
 */
const ALLOWED = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "title", "description"]);
const MAX_DEPTH = 10;
const MAX_PROPERTIES = 5000;

export function strictSubsetProblems(schema: unknown): string[] {
  const problems: string[] = [];
  let properties = 0;
  const types = (n: Record<string, unknown>): string[] => (Array.isArray(n["type"]) ? (n["type"] as string[]) : [String(n["type"])]);

  function walk(node: unknown, at: string, depth: number): void {
    if (typeof node !== "object" || node === null || Array.isArray(node)) {
      problems.push(`${at}: schema node is not an object`);
      return;
    }
    const n = node as Record<string, unknown>;
    if (depth > MAX_DEPTH) problems.push(`${at}: nesting deeper than ${MAX_DEPTH}`);
    for (const k of Object.keys(n)) if (!ALLOWED.has(k)) problems.push(`${at}: keyword "${k}" is outside the allowed subset`);
    const t = types(n);
    if (t.length > 1 && !(t.length === 2 && t.includes("null"))) problems.push(`${at}: type union may only add "null"`);
    if (t.includes("object")) {
      const props = (n["properties"] ?? {}) as Record<string, unknown>;
      const required = Array.isArray(n["required"]) ? (n["required"] as string[]) : [];
      if (n["additionalProperties"] !== false) problems.push(`${at}: additionalProperties must be false`);
      for (const key of Object.keys(props)) if (!required.includes(key)) problems.push(`${at}: "${key}" is not in required`);
      for (const key of required) if (!(key in props)) problems.push(`${at}: required "${key}" has no property`);
      properties += Object.keys(props).length;
      for (const [key, sub] of Object.entries(props)) walk(sub, `${at}/${key}`, depth + 1);
    }
    if (t.includes("array")) {
      if (n["items"] === undefined) problems.push(`${at}: array needs items`);
      else walk(n["items"], `${at}/items`, depth + 1);
    }
  }

  walk(schema, "", 1);
  if (typeof schema === "object" && schema !== null && !types(schema as Record<string, unknown>).includes("object")) {
    problems.push("root must be an object");
  }
  if (properties > MAX_PROPERTIES) problems.push("too many properties");
  return problems;
}

for (const name of ["handoff", "plan", "verdict"] as const satisfies readonly SchemaName[]) {
  test(`${name}.schema.json stays inside the strict structured-output subset`, () => {
    assert.deepEqual(strictSubsetProblems(readSchema(name)), []);
  });
}

test("the subset checker itself catches each violation", () => {
  const base = () => structuredClone(readSchema("handoff")) as Record<string, any>;
  const cases: [string, (s: Record<string, any>) => void, RegExp][] = [
    ["missing additionalProperties", (s) => delete s["additionalProperties"], /additionalProperties/],
    ["optional (not required) field", (s) => s["required"].pop(), /not in required/],
    ["nested object loses additionalProperties", (s) => delete s["properties"].agent.additionalProperties, /agent: additionalProperties/],
    ["array item object not strict", (s) => (s["properties"].decisions.items.required = ["what"]), /"why" is not in required/],
    ["oneOf keyword", (s) => (s["properties"].status = { oneOf: [{ type: "string" }] }), /oneOf/],
    ["allOf at root", (s) => (s["allOf"] = []), /allOf/],
    ["pattern keyword", (s) => (s["properties"].run_id.pattern = "^r-"), /pattern/],
    ["$ref", (s) => (s["properties"].notes = { $ref: "#/x" }), /\$ref/],
    ["union with a non-null type", (s) => (s["properties"].blocker.type = ["string", "number"]), /only add "null"/],
    ["non-object root", (s) => (s["type"] = "array"), /root must be an object/],
  ];
  for (const [label, mutate, expected] of cases) {
    const s = base();
    mutate(s);
    assert.match(strictSubsetProblems(s).join("\n"), expected, label);
  }
});

test("handoff keeps blocker and verify_ref as required nullable fields", () => {
  const s = readSchema("handoff") as { required: string[]; properties: Record<string, { type: unknown }> };
  for (const k of ["blocker", "verify_ref"]) {
    assert.ok(s.required.includes(k));
    assert.deepEqual(s.properties[k]?.type, ["string", "null"]);
  }
});
