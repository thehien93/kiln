import type { ProjectGit } from "../git/index.ts";
import type { Limits, Slot } from "../workspace/index.ts";

/**
 * Where the app of the head stopped, in the order of spec 7.4: the export of the commit, the engine's own emptying of the
 * dependency and writable paths, the install, the rebuild of the allowlist, the integrity check, `setup-generate`, `start`,
 * `healthcheck`.
 */
export type AppStage = "export" | "prepare" | "install" | "rebuild" | "integrity" | "generate" | "start" | "healthcheck";

/** What the engine needs to start the app of one head: all of it comes from the project config AT BASE, never from the head. */
export type AppPlan = {
  /** From project.yaml `commands`: command words, never given to a shell. All four are needed to grade the app. */
  commands: { setupInstall: string; setupGenerate: string; start: string; healthcheck: string };
  /** `workspace.writable_paths` and `workspace.dependency_paths`. */
  writablePaths: readonly string[];
  dependencyPaths?: readonly string[];
  /** The packages whose build scripts may run after the install (the same field as `VerifyOptions.rebuild`). */
  rebuild?: { manager: string; packages: readonly string[] };
  projectGuardrails?: readonly string[];
  /** Limits of the install, the generate step and the app container. */
  limits?: Partial<Limits>;
  installTimeoutMs?: number;
  rebuildTimeoutMs?: number;
  /** `setup-generate`. Default 10 minutes. */
  generateTimeoutMs?: number;
  /** How long `healthcheck` may keep failing after `start` before the app is called not started. Default 2 minutes. */
  healthTimeoutMs?: number;
};

export type AppStartOptions = AppPlan & {
  slot: Slot;
  project: ProjectGit;
  /** The exact commit of the head, in engine.git. */
  sha: string;
  image?: string;
  verifyId?: string;
};

/** The app of a head did not start. Data, not an exception: whether it was the head, the setup or the machine is decided by the caller (spec 4.4 "Setup fail"), never by this text. */
export type AppFailure = {
  stage: AppStage;
  outcome: "failed" | "timed_out";
  /** Engine text. */
  reason: string;
  /** Last lines of the output of the failed step: untrusted, for a person. */
  logTail: string;
  verifyId: string;
};

/** A running app. `stop` removes everything the start created (containers, volumes, the run database) and says whether it all went. */
export type AppHandle = {
  /** `http://kiln-app:<port>` on the slot network. */
  origin: string;
  verifyId: string;
  /** How many times `healthcheck` ran before it passed. */
  healthchecks: number;
  stop: () => Promise<boolean>;
};

export type AppResult = { ok: true; app: AppHandle } | { ok: false; failure: AppFailure };
