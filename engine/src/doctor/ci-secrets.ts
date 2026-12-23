import { compileGlobSet, matchGuardrail } from "../guardrails/match.ts";
import { safePath } from "../publish/errors.ts";
import type { Finding } from "./types.ts";
import { triggersOf } from "./workflows.ts";
import type { Trigger, Workflow } from "./workflows.ts";

// Events that cannot run a workflow on a branch of this repo. Everything else, and any event not listed, counts as
// reachable from `kiln/*` (fail closed). `workflow_dispatch` can run on any ref, but only a person starts it.
const NOT_FROM_BRANCH: ReadonlySet<string> = new Set([
  "schedule", "workflow_dispatch", "repository_dispatch", "release", "issues", "issue_comment", "discussion", "discussion_comment",
  "label", "milestone", "watch", "fork", "gollum", "page_build", "public", "registry_package", "workflow_call",
]);

const KILN_SAMPLE = "kiln/task";

/** A push trigger with `branches` that cannot match `kiln/*` does not reach it. A pattern the glob compiler refuses counts as a match. */
function pushReaches(t: Trigger): boolean {
  if (t.branches === undefined) return true;
  try {
    const set = compileGlobSet(t.branches);
    return matchGuardrail(set, KILN_SAMPLE) !== undefined;
  } catch {
    return true;
  }
}

export function reachesKilnBranch(doc: Record<string, unknown>): boolean {
  return triggersOf(doc).some((t) => (t.event === "push" ? pushReaches(t) : !NOT_FROM_BRANCH.has(t.event)));
}

const SECRET_REF = /secrets\s*\.\s*([A-Za-z_][\w-]*)/gi;

function textUsesSecret(s: string): boolean {
  if (/secrets\s*\[/i.test(s) || /toJSON\(\s*secrets\s*\)/i.test(s)) return true;
  for (const m of s.matchAll(SECRET_REF)) if ((m[1] ?? "").toUpperCase() !== "GITHUB_TOKEN") return true;
  return false;
}

/** Any string under `node` that names a secret other than GITHUB_TOKEN, or a `secrets: inherit` key. Keys are read too. */
export function usesSecrets(node: unknown, key = ""): boolean {
  if (typeof node === "string") return textUsesSecret(node) || (key === "secrets" && node.trim() === "inherit");
  if (Array.isArray(node)) return node.some((n) => usesSecrets(n, key));
  if (typeof node === "object" && node !== null) {
    return Object.entries(node).some(([k, v]) => textUsesSecret(k) || usesSecrets(v, k));
  }
  return false;
}

/**
 * Spec 7.2 (c), for a repo without environments: no workflow that can run on `kiln/*` may use a repo secret.
 * A job with `environment:` is only a warning-level note, because whether the environment has required reviewers
 * needs a permission the engine's token does not have (named as not proved in the PR).
 */
export function checkCiSecrets(workflows: readonly Workflow[]): Finding[] {
  const out: Finding[] = [];
  for (const w of workflows) {
    if (!reachesKilnBranch(w.doc)) continue;
    const file = safePath(w.file);
    const { jobs, ...top } = w.doc;
    if (usesSecrets(top)) {
      out.push({ level: "error", code: "ci_secret_on_kiln", message: `workflow ${file} can run on kiln/* and uses a secret outside any job` });
    }
    for (const [id, job] of Object.entries(typeof jobs === "object" && jobs !== null ? jobs : {})) {
      if (!usesSecrets(job)) continue;
      const guarded = typeof job === "object" && job !== null && (job as Record<string, unknown>)["environment"] !== undefined;
      out.push(
        guarded
          ? { level: "info", code: "ci_environment_unverified", message: `workflow ${file}, job ${safePath(id)}: uses a secret through an environment; required reviewers are not verified` }
          : { level: "error", code: "ci_secret_on_kiln", message: `workflow ${file}, job ${safePath(id)}: can run on kiln/* and uses a secret without an environment` },
      );
    }
  }
  return out;
}
