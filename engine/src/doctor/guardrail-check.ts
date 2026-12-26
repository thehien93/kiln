import type { Project } from "../contract/types.ts";
import type { TreeSource } from "../guardrails/tree-source.ts";
import type { DoctorInput } from "./doctor.ts";
import { GithubError } from "./github.ts";
import { resolveGuardrailImports } from "./guardrail-resolve/resolve.ts";
import { issue } from "./guardrail-resolve/context.ts";
import { checkNodeManifest } from "./node-manifest.ts";
import { githubTreeSource } from "./sources.ts";
import type { Finding } from "./types.ts";

type Args = { input: DoctorInput; project: Project; repo: string; base: string; sha: string | undefined };

/** Fixed text only: the error of a failed read can carry a URL or a token (L118). */
function failure(e: unknown): Finding {
  const why = e instanceof GithubError ? `GitHub gave no usable answer (${e.code})` : "the checkout could not be read";
  return issue("error", "guardrail_unreadable", `the base commit could not be read for the guardrail check: ${why}`);
}

/**
 * Spec 7.3, "package nội bộ": every repo file or folder that the grader config reads (imports, plugins, commands)
 * and that no guardrail glob covers is an error that prints the line to add. The source is the base commit, from GitHub
 * when the base head is known, else from the local checkout; never the working copy when a commit is there (P10).
 */
export async function checkGuardrailImports(a: Args): Promise<Finding[]> {
  const out: Finding[] = [];
  const { input } = a;
  const useGithub = input.client !== undefined && a.sha !== undefined;
  const sources: { source: TreeSource; github: boolean }[] = [];
  try {
    if (useGithub) sources.push({ source: githubTreeSource(input.client as NonNullable<typeof input.client>, a.repo, a.sha as string), github: true });
    else if (input.localRepo !== undefined) {
      const local = await input.localRepo(a.base);
      if (local.note !== undefined) out.push(issue("warn", "guardrail_source_worktree", local.note));
      sources.push({ source: local.source, github: false });
    }
  } catch (e) {
    return [...out, failure(e)];
  }
  const first = sources[0];
  if (first === undefined) return [issue("error", "guardrail_unreadable", "no repository source was given, so the guardrail check was not run")];
  const commands = [a.project.commands.verify];
  let used = first.source;
  let r = await resolveGuardrailImports(first.source, input.guardrailGlobs, { commands });
  if (!r.listed && first.github && input.localRepo !== undefined) {
    // The tree was too large for one GitHub answer, or GitHub failed: a local checkout of the very same commit answers instead.
    const local = await input.localRepo(a.base).catch(() => undefined);
    if (local !== undefined && local.sha !== undefined && local.sha === a.sha) {
      used = local.source;
      r = await resolveGuardrailImports(local.source, input.guardrailGlobs, { commands });
    }
  }
  // Only a tree that could be listed is judged: otherwise guardrail_unreadable already says the base was not read.
  if (r.listed) {
    try {
      out.push(...(await checkNodeManifest(used)));
    } catch (e) {
      return [...out, failure(e)];
    }
  }
  const written = input.guardrailLinesWritten === true;
  return [...out, ...r.findings.map((f) => (written && r.fixable.has(f) ? { ...f, level: "warn" as const, message: `${f.message} (install wrote it: commit .kiln/guardrail-paths to the base branch)` } : f))];
}
