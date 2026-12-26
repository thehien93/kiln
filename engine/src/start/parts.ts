import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { loadTask, resolveLimits } from "../contract/index.ts";
import { DEFAULT_STEPS_PER_RUN } from "../context/index.ts";
import { createProjectRepos, taskBranch } from "../git/index.ts";
import { KIT_DIR } from "../guardrails/kit.ts";
import { finalizeOnly, unfinalizedTasks } from "../run/finalize-pass.ts";
import type { FinalizePort } from "../run/finalize.ts";
import { findingKind } from "../reconciler/finding-kind.ts";
import { ticketRefOf } from "../reconciler/facts.ts";
import type { Task } from "../store/index.ts";
import { taskFileOf } from "./task-runner.ts";
import { makeRedactor } from "../adapters/agent/index.ts";
import { DossierError, healJournal, openDossier } from "../dossier/index.ts";
import { listTasks } from "../store/index.ts";
import { DEFAULT_RISK_POLICY, intakePass } from "../intake/index.ts";
import type { ReadinessModel } from "../intake/index.ts";
import type { PrClient } from "../pr/index.ts";
import { gitPatchIds, gitRevertSource, githubPhasesPort, githubTicketsPort, humanNotifier, newSlotMemory, reconcileTick, sqliteQuarantine } from "../reconciler/index.ts";
import type { Finding, ReconcilerDeps, Signal } from "../reconciler/index.ts";
import { activeSwitch } from "../run/switches.ts";
import type { ProjectSlotsLock } from "../scheduler/index.ts";
import type { TrackerAdapter } from "../tracker/types.ts";
import type { PartsInput, StartParts } from "../cli/start.ts";
import { cleanText } from "../state/clean.ts";
import { dependsOnFile } from "./depends.ts";

/** What `kiln start` takes from outside the process: the tracker, the pull requests, the engine repository and the model of the readiness check. Each is built from the environment by `externalsFromEnv`, or by a fake in a test. */
export type Externals = {
  tracker: TrackerAdapter;
  prs: PrClient;
  /** `engine.git`: the base branch is read here (reverts, patch-ids). */
  gitDir: string;
  /** Brings the base branch of `gitDir` up to date. */
  fetchBase: () => Promise<void>;
  /** Fetches the base branch and answers the SHA it is at (the base a pending Finalize is read against). */
  baseSha: () => Promise<string>;
  /** The project-level start-up recovery of the loop (what `openRuntime` builds as `RunDeps.startup`). */
  startup: (lock: ProjectSlotsLock) => Promise<unknown>;
  readiness: ReadinessModel;
  modelName: string;
  /** The login the tracker token acts as: a close by it is the engine's own (spec 7.2). */
  engineLogin: string;
  /** Every secret the engine holds: none reaches a comment, an event or the report. */
  secrets: readonly string[];
};

const describe = (s: Signal): string => `${s.kind}${"taskId" in s ? ` ${s.taskId}` : ""}`;

/**
 * A crash between a handoff and its journal lines is repaired here, once, for every task of the project before anything
 * runs. A journal is written by whoever runs the task, so this runs only while the project lock is ours: it is renewed
 * before each task, and a lock that was lost (another engine or `kiln run` owns the project now) stops the healing.
 */
function healJournals(i: PartsInput, lock: ProjectSlotsLock, say: (kind: string, text: string, taskId?: string) => void): void {
  for (const t of listTasks(i.store).filter((x) => x.project === i.project.id)) {
    i.store.renewTaskLock(lock.lock);
    try {
      const healed = healJournal(openDossier(i.home, i.project.id, t.id));
      if (healed > 0) say("journal.healed", `${healed} journal line(s) were missing after a crash and were written again`, t.id);
    } catch (e) {
      if (e instanceof DossierError && e.code === "missing") continue; // a task that never had a dossier
      say("journal.heal-failed", e instanceof Error ? e.message : String(e), t.id);
    }
  }
}

/** The same masking the agents' output gets: each secret raw, as base64 (all alignments) and in parts. Not only the exact value. */
export function redactorOf(secrets: readonly string[]): (text: string) => string {
  return makeRedactor(Object.fromEntries(secrets.map((s, n) => [`SECRET_${n}`, s])));
}

type Say = (kind: string, text: string, taskId?: string) => void;

/**
 * A finding of the reconciler is an engine event of the kind of its code (`findingKind`). One that cannot be recorded is itself an engine event of a
 * fixed kind: it is never only a line in a log, and it never stops the tick.
 */
export function findingReporter(say: Say): (f: Finding) => void {
  return (f) => {
    try {
      say(findingKind(f.code), `${f.phase}: ${f.detail}`, f.taskId ?? undefined);
    } catch (e) {
      say("finding.unrecorded", `a finding could not be recorded (${f.phase}, code ${String(f.code).slice(0, 40)}): ${e instanceof Error ? e.name : "error"}`, f.taskId ?? undefined);
    }
  };
}
type Limits = ReturnType<typeof resolveLimits>;

function reconcilerDeps(i: PartsInput, x: Externals, limits: Limits, redact: ReturnType<typeof redactorOf>, notifier: ReturnType<typeof humanNotifier>, say: Say): ReconcilerDeps {
  return {
    store: i.store, clock: i.clock, project: i.project.id, limits: { maxAttempts: limits.max_attempts, maxInfra: limits.max_infra_retries, maxMergeLaps: limits.max_merge_laps },
    redact, maxRuns: limits.max_runs, prs: x.prs, risk: DEFAULT_RISK_POLICY,
    tickets: githubTicketsPort({ adapter: x.tracker, redact, store: i.store, project: i.project.id, clock: i.clock, notice: notifier.notice }),
    phases: githubPhasesPort({ adapter: x.tracker, engineLogin: x.engineLogin }),
    dependsOn: dependsOnFile(i.home, i.rep),
    base: gitRevertSource({ store: i.store, project: i.project.id, gitDir: x.gitDir, baseBranch: i.project.repo.base_branch, notify: notifier.notice, refresh: x.fetchBase }),
    control: i.control,
    slots: { pool: i.pool, quarantine: sqliteQuarantine(i.store, i.project.id), notifyHuman: notifier.notifyHuman },
    patchIds: gitPatchIds({ store: i.store, gitDir: x.gitDir, fetch: x.fetchBase }),
    signal: (s) => say(`signal.${s.kind}`, describe(s), "taskId" in s ? s.taskId : undefined),
    report: findingReporter(say),
  };
}

/** The Finalize of the loop's tasks and the pass over the ones no worker holds. */
function finalizing(i: PartsInput, x: Externals, limits: Limits, redact: ReturnType<typeof redactorOf>, say: Say): Pick<StartParts, "finalizeFor" | "finalizePass"> {
  const finalizeFor = (taskId: string): FinalizePort => ({
    client: x.prs,
    knownSecrets: x.secrets,
    // Idempotent by the marker: a crash between this comment and the `pr.linked` event runs it again and posts nothing twice.
    linkTracker: async (pr) => {
      const marker = `<!-- kiln:pr ${createHash("sha256").update(`${taskId}\u0000${pr.number}`).digest("hex").slice(0, 24)} -->`; // the shape the tracker accepts (`id` has no `#` or `:`)
      await x.tracker.commentOnce(ticketRefOf({ id: taskId }), marker, `${marker}\nKiln opened a draft pull request for this ticket: ${cleanText(pr.url, redact, 300)}`);
    },
  });
  /** What Finalize needs for a task that no worker holds: its config at the current base, read from the task file intake wrote. */
  async function pendingInput(t: Task, baseSha: string): Promise<Parameters<typeof finalizeOnly>[0]> {
    const task = loadTask(readFileSync(taskFileOf(i.home, i.project.id, t.id), "utf8"));
    const git = await createProjectRepos(dirname(x.gitDir)); // the repos folder that holds `engine.git`
    return {
      cfg: { project: i.project, task, limits, baseSha, ref: `refs/heads/${taskBranch(task.task_id)}`, remoteUrl: i.remoteUrl, stepsPerRun: DEFAULT_STEPS_PER_RUN, kitDir: KIT_DIR },
      git, home: i.home, dossier: openDossier(i.home, i.project.id, t.id), agentEnv: {}, store: i.store, clock: i.clock,
      activeSwitch: () => activeSwitch(i.home, i.project.id), finalize: finalizeFor(t.id),
    };
  }
  /** Every task that is PR_OPEN without its draft PR recorded (an accept whose process died, a GitHub outage): one task's failure does not stop the others. */
  async function finalizePass(): Promise<void> {
    const { tasks, truncated } = unfinalizedTasks(i.store, i.project.id);
    if (truncated) say("finalize.truncated", "more tasks wait for Finalize than one pass walks: the rest follow in a later pass");
    if (tasks.length === 0) return;
    const baseSha = await x.baseSha();
    for (const t of tasks) {
      try {
        const out = await finalizeOnly(await pendingInput(t, baseSha));
        if (out.kind === "ran" && out.end !== undefined) say("finalize.end", `${out.end.status}: ${out.end.reason}${out.end.detail === undefined ? "" : ` (${out.end.detail})`}`, t.id);
      } catch (e) {
        say("finalize.failed", e instanceof Error ? e.message : String(e), t.id);
      }
    }
  }
  return { finalizeFor, finalizePass };
}

/**
 * The tick and the recovery of `kiln start`, made from the real parts: the intake pass (#170) and the reconciler (#172) over
 * the injected externals. Nothing here decides state; every part is the module that owns it.
 */
export function composeParts(i: PartsInput, x: Externals): StartParts {
  const limits = resolveLimits(i.project);
  const redact = redactorOf(x.secrets);
  const notifier = humanNotifier({ store: i.store, project: i.project.id, redact });
  const say = (kind: string, text: string, taskId?: string): void => i.rep.event(kind, cleanText(text, redact, 300), taskId);
  const memory = newSlotMemory();
  const deps = reconcilerDeps(i, x, limits, redact, notifier, say);
  const { finalizeFor, finalizePass } = finalizing(i, x, limits, redact, say);
  return {
    finalizeFor, finalizePass,
    recover: async (lock) => {
      healJournals(i, lock, say);
      await x.startup(lock);
    },
    tick: async () => {
      const pass = await intakePass({
        store: i.store, tracker: x.tracker, home: i.home, project: i.project.id, limits, policy: DEFAULT_RISK_POLICY, model: x.readiness, modelName: x.modelName,
        clock: i.clock, secrets: x.secrets, activeSwitch: () => activeSwitch(i.home, i.project.id),
        signal: (s) => say(`signal.${s.kind}`, `${s.taskId}: ${s.detail}`, s.taskId),
      });
      if (pass.listError !== undefined) say("intake.list-failed", pass.listError);
      await reconcileTick(deps, memory);
    },
  };
}
