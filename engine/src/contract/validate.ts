import { readFileSync } from "node:fs";
import { Ajv } from "ajv";
import type { ErrorObject, ValidateFunction } from "ajv";
import { ContractError, MAX_ISSUES } from "./errors.ts";
import type { ContractIssue } from "./errors.ts";

export type SchemaName = "project" | "task" | "plan" | "handoff" | "verify-result" | "verdict";

export const SCHEMA_NAMES: readonly SchemaName[] = ["project", "task", "plan", "handoff", "verify-result", "verdict"];

export function schemaPath(name: SchemaName): URL {
  return new URL(`../../../spec/${name}.schema.json`, import.meta.url);
}

/** The parsed schema document, e.g. to hand to `claude --json-schema` or write for `codex --output-schema`. */
export function readSchema(name: SchemaName): Record<string, unknown> {
  return JSON.parse(readFileSync(schemaPath(name), "utf8")) as Record<string, unknown>;
}

// strict: unknown keywords in our own schemas are bugs. allErrors: report every field problem at once.
const ajv = new Ajv({ strict: true, allErrors: true });
const validators = new Map<SchemaName, ValidateFunction>();

function validatorFor(name: SchemaName): ValidateFunction {
  let v = validators.get(name);
  if (v === undefined) {
    v = ajv.compile(readSchema(name));
    validators.set(name, v);
  }
  return v;
}

function describe(e: ErrorObject): ContractIssue {
  const params = e.params as Record<string, unknown>;
  switch (e.keyword) {
    case "additionalProperties":
      return { path: `${e.instancePath}/${String(params["additionalProperty"])}`, message: "unknown field" };
    case "required":
      return { path: `${e.instancePath}/${String(params["missingProperty"])}`, message: "required field is missing" };
    case "enum":
      return { path: e.instancePath, message: `must be one of ${JSON.stringify(params["allowedValues"])}` };
    case "type":
      return { path: e.instancePath, message: `must be ${String(params["type"])}` };
    default:
      return { path: e.instancePath, message: e.message ?? "is invalid" };
  }
}

/** Validate parsed data. Throws ContractError("schema_invalid"); never an ajv error. */
export function validateAgainst<T>(name: SchemaName, data: unknown): T {
  const v = validatorFor(name);
  if (v(data)) return data as T;
  const errors = v.errors ?? [];
  const issues = errors.slice(0, MAX_ISSUES).map(describe);
  throw new ContractError("schema_invalid", issues.length > 0 ? issues : [{ path: "", message: "does not match schema" }]);
}
