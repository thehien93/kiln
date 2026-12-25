import { resolveLimits } from "../contract/index.ts";
import { makeRedactor } from "../adapters/agent/index.ts";
import { DossierError, healJournal, openDossier } from "../dossier/index.ts";
import { listTasks } from "../store/index.ts";
import { DEFAULT_RISK_POLICY, intakePass } from "../intake/index.ts";
import type { ReadinessModel } from "../intake/index.ts";
import type { PrClient } from "../pr/index.ts";
import { gitPatchIds, gitRevertSource, githubTicketsPort, humanNotifier, newSlotMemory, reconcileTick, sqliteQuarantine } from "../reconciler/index.ts";
import type { ReconcilerDeps, Signal } from "../reconciler/index.ts";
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
  /** The project-level start-up recovery of the loop (what `openRuntime` builds as `RunDeps.startup`). */
  startup: (lock: ProjectSlotsLock) => Promise<unknown>;
  readiness: ReadinessModel;
  modelName: string;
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
  const deps: ReconcilerDeps = {
    store: i.store, clock: i.clock, project: i.project.id, limits: { maxAttempts: limits.max_attempts, maxInfra: limits.max_infra_retries, maxMergeLaps: limits.max_merge_laps },
    redact, maxRuns: limits.max_runs, prs: x.prs, risk: DEFAULT_RISK_POLICY,
    tickets: githubTicketsPort({ adapter: x.tracker, redact, store: i.store, project: i.project.id, clock: i.clock, notice: notifier.notice }),
    dependsOn: dependsOnFile(i.home, i.rep),
    base: gitRevertSource({ store: i.store, project: i.project.id, gitDir: x.gitDir, baseBranch: i.project.repo.base_branch, notify: notifier.notice, refresh: x.fetchBase }),
    control: i.control,
    slots: { pool: i.pool, quarantine: sqliteQuarantine(i.store, i.project.id), notifyHuman: notifier.notifyHuman },
    patchIds: gitPatchIds({ store: i.store, gitDir: x.gitDir, fetch: x.fetchBase }),
    signal: (s) => say(`signal.${s.kind}`, describe(s), "taskId" in s ? s.taskId : undefined),
    report: (f) => say(`finding.${f.code}`, `${f.phase}: ${f.detail}`, f.taskId ?? undefined),
  };
  return {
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
