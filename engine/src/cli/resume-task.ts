import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { makeRedactor } from "../adapters/agent/index.ts";
import { acceptDossier } from "../checkpoint/index.ts";
import { loadProject, resolveLimits } from "../contract/index.ts";
import type { Project } from "../contract/index.ts";
import { DossierError, heaviestEvidence, openDossier } from "../dossier/index.ts";
import type { Io } from "../entry.ts";
import { fetchBase, openProjectRepos, taskBranch } from "../git/index.ts";
import { KIT_DIR, loadGuardrailPaths } from "../guardrails/index.ts";
import { gitBaseReader } from "../context/index.ts";
import { gitAuthEnv } from "../publish/index.ts";
import { collectAnswers, describeAnswers } from "../resume/answers.ts";
import type { AnswerBatch } from "../resume/answers.ts";
import { adoptsHead, planResume, resumeTask } from "../resume/act.ts";
import type { Adoption } from "../resume/act.ts";
import { takeHead } from "../resume/head.ts";
import type { RemoteSpec } from "../resume/head.ts";
import { blockedMarker } from "../reconciler/blocked-duty.ts";
import { lastBlockSeq } from "../state/index.ts";
import { oneLine } from "../run/switches.ts";
import { remoteUrlOf, scannerFor } from "../run/runtime.ts";
import { githubFromEnv } from "../start/externals.ts";
import type { Store } from "../store/index.ts";
import type { CliContext } from "./commands.ts";
import { doerOf, homeOf, limitsOf, openStore, projectIdOf, shown, taskIdOf, withActLock } from "./task-act.ts";

export const RESUME_TASK_USAGE = `  resume <task> [--project <dir>] [--head <sha>] [--home <dir>]   The act of a person on a BLOCKED task, by its id as \`kiln status\` prints it or by its task.yaml.
                            Works beside a running \`kiln start\`, which takes the task again. Refused, with the reason and no change, for a task that is not
                            blocked, one whose lock is held, or an unknown id. It resets the counters, refills the budget of the task once, gives +50% runs,
                            and sends the task back to the stage it was blocked in (to its PR when blocked after the PR). When the branch was moved by a person
                            it takes that head in (checked like a push of the engine, shown first; --head names the one you saw). Comments on the ticket written
                            after the block by people with write access reach the next run. With a task.yaml it also shows and accepts a dossier changed
                            outside the engine (--project is the folder of .kiln/project.yaml, default: the current directory)`;

async function loadProjectAt(dir: string): Promise<Project | string> {
  try {
    return loadProject(readFileSync(join(dir, ".kiln", "project.yaml"), "utf8"), { guardrailGlobs: await loadGuardrailPaths(KIT_DIR) });
  } catch (e) {
    return `no usable .kiln/project.yaml in ${oneLine(dir)}: ${shown(e instanceof Error ? e.message : "unreadable", (t) => t, 300)}`;
  }
}

const secretsOf = (env: CliContext["env"]): Record<string, string> => Object.fromEntries(Object.entries(env).filter(([k, v]) => v !== undefined && /KEY|TOKEN|SECRET/.test(k)) as [string, string][]);

type Env = { dir: string; store: Store; id: string; home: string; project: Project | undefined; projectNote: string | undefined; redact: (t: string) => string; io: Io; ctx: CliContext; head: string | undefined };

/** The remote the head is read from: the project's, with the token of the engine for https (a test names a local repository). */
async function remoteOf(e: Env, project: Project): Promise<RemoteSpec> {
  const git = await openProjectRepos(join(e.home, "projects", project.id, "repos"));
  const url = e.ctx.act?.remoteUrl ?? remoteUrlOf(project, e.dir);
  if (!url.startsWith("https://") && !url.startsWith("http://")) return { git, url, redact: e.redact };
  const gh = githubFromEnv({ project, env: e.ctx.env, remoteUrl: url, clock: e.ctx.clock, fetch: e.ctx.fetch ?? fetch });
  const { token } = await gh.providers.publish.getToken();
  return { git, url, env: gitAuthEnv(url, token), redact: makeRedactor({ ...secretsOf(e.ctx.env), token }) };
}

async function headOf(e: Env, project: Project): Promise<{ adoption: Adoption } | { error: string }> {
  const remote = await remoteOf(e, project);
  const base = await fetchBase(remote.git, { url: remote.url, base: project.repo.base_branch, ...(remote.env === undefined ? {} : { env: remote.env }) });
  const scanner = await scannerFor(KIT_DIR, await gitBaseReader(remote.git.engineGit, base));
  const branch = taskBranch(e.id);
  const taken = await takeHead({ remote, branch, base, scanner, expect: e.head, onStep: e.ctx.act?.onStep });
  if (taken.kind === "refused") return { error: taken.message };
  return { adoption: { project: project.id, ref: `refs/heads/${branch}`, sha: taken.sha } };
}

async function answersOf(e: Env): Promise<AnswerBatch | string> {
  if (e.project === undefined) return e.projectNote ?? "no project";
  const seq = lastBlockSeq(e.store.listEvents(e.id));
  if (seq === undefined) return "this block has no recorded entry, so no comment was read as an answer";
  let gh: ReturnType<typeof githubFromEnv>;
  try {
    gh = githubFromEnv({ project: e.project, env: e.ctx.env, remoteUrl: remoteUrlOf(e.project, e.dir), clock: e.ctx.clock, fetch: e.ctx.fetch ?? fetch });
  } catch (err) {
    return `comments on the ticket were not read: ${shown(err instanceof Error ? err.message : "no GitHub configuration", e.redact, 300)}`;
  }
  const ref = /#([^@#]+)(?:@v\d+)?$/.exec(e.id)?.[1];
  if (ref === undefined) return "the id of the task has no ticket";
  return await collectAnswers({ tracker: gh.tracker, ref, marker: blockedMarker(e.id, seq), engineLogin: gh.login, redact: e.redact });
}

/** True when a difference was accepted, false when none waited, or the way out as text when the dossier is over the bound of a snapshot (#195). */
async function acceptsDossier(e: Env, taskId: string): Promise<boolean | string> {
  const dossier = openDossier(e.home, projectIdOf(taskId), taskId);
  let a;
  try {
    a = await acceptDossier(e.store, dossier, e.redact);
  } catch (err) {
    if (!(err instanceof DossierError) || err.code !== "too_large") throw err;
    const heavy = heaviestEvidence(dossier).map((w) => `${w.path} (${w.entries} paths, ${Math.ceil(w.bytes / 1024)} KiB)`);
    return `${shown(err.message, e.redact, 300)}. The dossier is over the bound of a snapshot, so it cannot be accepted as it is. Remove old evidence that nobody needs (one folder of evidence/ per run, in ${shown(dossier.root, e.redact, 300)}), then run this command again.${heavy.length === 0 ? "" : ` Heaviest: ${shown(heavy.join(", "), e.redact, 600)}.`}`;
  }
  if (!a.pending) return false;
  if (a.equalsExpected) e.io.stdout("kiln: the dossier equals the last expected state again (the foreign change was undone)\n");
  for (const [kind, paths] of [["changed", a.listed.changed], ["added", a.listed.added], ["removed", a.listed.removed]] as const) {
    if (paths.length > 0) e.io.stdout(`kiln: ${kind}: ${paths.join(", ")}\n`);
  }
  if (a.listed.more > 0) e.io.stdout(`kiln: and ${a.listed.more} more\n`);
  e.io.stdout(`kiln: accepted the dossier (${a.checksum.slice(0, 12)})\n`);
  return true;
}

/**
 * `kiln resume <task>`: the act of a person on a BLOCKED task (spec 4.2). It never opens the runtime, so it works beside `kiln start`; it takes the task lock
 * (a few tries, then it names the holder), checks, does the slow work (dossier, head, comments) without writing the task, and then writes everything in
 * ONE transaction (resume/act.ts). A kill before that transaction leaves the task BLOCKED and the command can be run again.
 */
export async function resumeTaskCommand(args: string[], io: Io, ctx: CliContext): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { project: { type: "string" }, head: { type: "string" }, home: { type: "string" }, repo: { type: "string" }, base: { type: "string" } } });
  const [target, extra] = positionals;
  if (target === undefined || extra !== undefined) {
    io.stderr("kiln resume: expected exactly one task (its id, or its task.yaml)\n");
    return 2;
  }
  const yaml = /\.ya?ml$/.test(target);
  const id = taskIdOf(target);
  const home = homeOf(values.home, ctx.env);
  const store = openStore(home, ctx.clock);
  if (typeof store === "string") {
    io.stderr(`kiln resume: ${store}\n`);
    return 1;
  }
  try {
    const dir = resolve(ctx.cwd, values.project ?? ".");
    const loaded = await loadProjectAt(dir);
    const project = typeof loaded === "string" ? undefined : loaded;
    const redact = makeRedactor(secretsOf(ctx.env));
    const e: Env = { dir, store, id, home, project, projectNote: typeof loaded === "string" ? loaded : undefined, redact, io, ctx, head: values.head };
    const limits = limitsOf(project === undefined ? undefined : resolveLimits(project));
    const out = await withActLock(store, id, ctx.act ?? {}, async (lock) => {
      const plan = planResume(store, id, ctx.clock().toISOString(), limits, redact);
      if ("kind" in plan) return plan;
      if (yaml) {
        const accepted = await acceptsDossier(e, id);
        if (typeof accepted === "string") return { kind: "refused" as const, code: "dossier-too-large" as const, message: accepted };
      }
      let adoption: Adoption | undefined;
      if (adoptsHead(plan.t)) {
        if (project === undefined) return { kind: "refused" as const, code: "head-needed" as const, message: `the head of the branch must be fetched and checked first: ${e.projectNote ?? "no project"} (pass --project <dir>)` };
        const h = await headOf(e, project);
        if ("error" in h) return { kind: "refused" as const, code: "head-refused" as const, message: h.error };
        adoption = h.adoption;
      }
      await ctx.act?.onStep?.("dossier");
      // A configuration that is missing is said and the act goes on; a read that failed is refused: the person wrote the answers for this run.
      let answers: AnswerBatch | string;
      try {
        answers = await answersOf(e);
      } catch (err) {
        return { kind: "refused" as const, code: "comments-unreadable" as const, message: `the comments of the ticket could not be read (${oneLine(err instanceof Error ? err.name : "error")}): nothing was changed; run the command again` };
      }
      if (typeof answers === "string") io.stdout(`kiln: ${answers}\n`);
      else io.stdout(`kiln: ${describeAnswers(answers)}\n`);
      return resumeTask({ store, taskId: id, lock, limits, redact, adoption, by: doerOf(ctx.env), ...(typeof answers === "string" ? {} : { answers }) });
    });
    if ("locked" in out) {
      io.stderr(`kiln resume: ${out.locked}\n`);
      return 1;
    }
    if (out.kind === "refused") {
      if (yaml && (out.code === "not-blocked" || out.code === "unknown-task")) {
        io.stdout("kiln: nothing to accept: no difference of the dossier waits for a person\n");
        io.stderr(`kiln resume: ${shown(out.message, redact)}\n`);
        return 0;
      }
      io.stderr(`kiln resume: ${shown(out.message, redact)}\n`);
      return 1;
    }
    await ctx.act?.onStep?.("committed");
    io.stdout(`kiln: resumed ${oneLine(id)}: the task is ${out.to}${out.adopted ? ", with the head of the branch as it is now" : ""}; \`kiln start\` takes it again (or run it with kiln run)\n`);
    return 0;
  } finally {
    store.close();
  }
}
