import { parseUntrusted } from "../contract/parse.ts";
import { ContractError } from "../contract/errors.ts";
import type { TreeSource } from "../guardrails/tree-source.ts";
import { safePath } from "../publish/errors.ts";
import type { Finding } from "./types.ts";

export const MAX_WORKFLOWS = 100;
export const MAX_WORKFLOW_BYTES = 256 * 1024;
const NAME_RE = /^[A-Za-z0-9._-]{1,100}\.ya?ml$/;

export type Workflow = { file: string; doc: Record<string, unknown> };

export type LoadedWorkflows = { workflows: Workflow[]; findings: Finding[] };

function rec(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function bad(code: Finding["code"], message: string): Finding {
  return { level: "error", code, message };
}

/**
 * Reads `*.yml` and `*.yaml` directly in the source's root (the `.github/workflows` directory; GitHub does not read
 * subdirectories). A symlink is an error, never skipped (L2). A file that cannot be decoded or parsed is an error:
 * YAML anchors and aliases are refused too, because the hardened parser has no way to read them (a limit, stated in
 * the PR): the doctor fails closed.
 */
export async function loadWorkflows(source: TreeSource): Promise<LoadedWorkflows> {
  const findings: Finding[] = [];
  const workflows: Workflow[] = [];
  let entries;
  try {
    entries = await source.list();
  } catch {
    return { workflows, findings: [bad("workflows_unreadable", "the workflow directory could not be listed")] };
  }
  const top = entries.filter((e) => !e.path.includes("/") && /\.ya?ml$/i.test(e.path));
  if (top.length > MAX_WORKFLOWS) {
    return { workflows, findings: [bad("workflows_unreadable", `more than ${MAX_WORKFLOWS} workflow files`)] };
  }
  for (const e of top.sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const label = safePath(e.path);
    if (e.kind !== "file" || e.invalidName === true || !NAME_RE.test(e.path)) {
      findings.push(bad("workflows_unreadable", `workflow ${label} is a ${e.kind === "file" ? "file with an unusable name" : e.kind}`));
      continue;
    }
    try {
      const buf = await source.read(e.path);
      if (buf === undefined) {
        findings.push(bad("workflows_unreadable", `workflow ${label} is not a regular file`));
        continue;
      }
      const doc = rec(parseUntrusted(buf, "yaml", MAX_WORKFLOW_BYTES));
      if (doc === undefined) findings.push(bad("workflow_unparsable", `workflow ${label} is not a YAML mapping`));
      else workflows.push({ file: e.path, doc });
    } catch (err) {
      const why = err instanceof ContractError ? `${err.code}: ${err.issues[0]?.message ?? ""}` : "unreadable";
      findings.push(bad(err instanceof ContractError ? "workflow_unparsable" : "workflows_unreadable", `workflow ${label}: ${safePath(why)}`));
    }
  }
  return { workflows, findings };
}

export const FILTER_KEYS = ["paths", "paths-ignore", "branches", "branches-ignore"] as const;
/** The events that create a check on the head of a kiln/* branch or of its PR. */
export const PR_EVENTS = ["push", "pull_request", "pull_request_target"] as const;

export type Trigger = { event: string; filters: string[]; branches: string[] | undefined };

/** `on:` as a string, a list or a map, in one shape. A missing or odd `on:` gives no trigger. */
export function triggersOf(doc: Record<string, unknown>): Trigger[] {
  const on = doc["on"];
  const one = (event: string, cfg: unknown): Trigger => {
    const c = rec(cfg);
    const branches = c?.["branches"];
    return {
      event,
      filters: c === undefined ? [] : FILTER_KEYS.filter((k) => c[k] !== undefined),
      branches: Array.isArray(branches) ? branches.filter((b): b is string => typeof b === "string") : undefined,
    };
  };
  if (typeof on === "string") return [one(on, undefined)];
  if (Array.isArray(on)) return on.filter((e): e is string => typeof e === "string").map((e) => one(e, undefined));
  const map = rec(on);
  return map === undefined ? [] : Object.entries(map).map(([event, cfg]) => one(event, cfg));
}

export type JobInfo = { id: string; display: string; dynamic: boolean };

/** The name GitHub shows for a job's check: `name:` else the id. A name with an expression, a matrix, or a reusable workflow is dynamic. */
export function jobsOf(doc: Record<string, unknown>): JobInfo[] {
  const jobs = rec(doc["jobs"]);
  if (jobs === undefined) return [];
  return Object.entries(jobs).map(([id, raw]) => {
    const job = rec(raw) ?? {};
    const name = typeof job["name"] === "string" ? job["name"] : id;
    const matrix = rec(job["strategy"])?.["matrix"] !== undefined;
    return { id, display: name, dynamic: name.includes("${{") || matrix || job["uses"] !== undefined };
  });
}
