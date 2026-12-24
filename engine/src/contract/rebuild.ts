import { readSchema } from "./validate.ts";

/**
 * The rebuild allowlist (`workspace.rebuild`, spec 7.4 step 1). The name rule, the manager list and both limits are
 * read from `spec/project.schema.json`, so the loader (which validates against that file) and `rebuildArgv` (which calls
 * `rebuildProblem`) cannot disagree: there is one copy of each value. rebuild.test.ts feeds one list of cases to both.
 */
interface RebuildRules {
  managers: readonly string[];
  name: RegExp;
  maxNameBytes: number;
  maxPackages: number;
}

function object(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`spec/project.schema.json: ${what} is not an object`);
  return v as Record<string, unknown>;
}

function readRules(): RebuildRules {
  const schema = readSchema("project");
  const defs = object(schema["$defs"], "$defs");
  const name = object(defs["packageName"], "$defs.packageName");
  const manager = object(defs["packageManager"], "$defs.packageManager");
  const workspace = object(object(schema["properties"], "properties")["workspace"], "workspace");
  const rebuild = object(object(workspace["properties"], "workspace.properties")["rebuild"], "workspace.rebuild");
  const packages = object(object(rebuild["properties"], "rebuild.properties")["packages"], "rebuild.packages");
  const { pattern } = name;
  const { maxLength } = name;
  const { maxItems } = packages;
  const { enum: managers } = manager;
  if (typeof pattern !== "string" || typeof maxLength !== "number" || typeof maxItems !== "number") throw new Error("spec/project.schema.json: the rebuild limits are missing");
  if (!Array.isArray(managers) || managers.some((m) => typeof m !== "string")) throw new Error("spec/project.schema.json: the package manager list is missing");
  // `u` as ajv compiles it.
  return { managers: managers as string[], name: new RegExp(pattern, "u"), maxNameBytes: maxLength, maxPackages: maxItems };
}

const RULES = readRules();

export const PACKAGE_MANAGERS: readonly string[] = Object.freeze([...RULES.managers]);
export const PACKAGE_NAME: RegExp = RULES.name;
/** Longest name, counted in bytes (the pattern allows ASCII only, so bytes and characters are the same: the count is in bytes anyway). */
export const MAX_PACKAGE_NAME_BYTES: number = RULES.maxNameBytes;
export const MAX_REBUILD_PACKAGES: number = RULES.maxPackages;

/** Why this is not an acceptable `workspace.rebuild`, or undefined. The same input the schema refuses. */
export function rebuildProblem(manager: string, packages: readonly string[]): string | undefined {
  if (!PACKAGE_MANAGERS.includes(manager)) return `rebuild manager must be one of ${PACKAGE_MANAGERS.join(", ")}`;
  if (packages.length > MAX_REBUILD_PACKAGES) return `rebuild allowlist has ${packages.length} entries, at most ${MAX_REBUILD_PACKAGES}`;
  for (const p of packages) {
    if (Buffer.byteLength(p) > MAX_PACKAGE_NAME_BYTES || !PACKAGE_NAME.test(p)) return `rebuild allowlist entry is not a package name: ${JSON.stringify(p.slice(0, 60))}`;
  }
  if (new Set(packages).size !== packages.length) return "rebuild allowlist names a package twice";
  return undefined;
}
