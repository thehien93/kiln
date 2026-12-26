import type { FencedStore } from "./fenced-store.ts";
import type { VerifyResult } from "../contract/index.ts";
import { loadSkill } from "../context/index.ts";
import { cleanFor, cleanPlain, say, word } from "./clean.ts";
import type { CleanText } from "./clean.ts";
import type { BaseReader } from "../context/index.ts";
import type { Dossier } from "../dossier/index.ts";
import { EvaluateFailure, evaluateHead, loadEvaluatorKit } from "../evaluate/index.ts";
import { reviewContract } from "../evaluate/review.ts";
import { ensureEvalImage } from "../evaluate/image.ts";
import type { EvaluateHeadInput, EvaluateHeadResult } from "../evaluate/index.ts";
import type { ProjectGit } from "../git/index.ts";
import { eventsInForce } from "../state/index.ts";
import type { Store } from "../store/index.ts";
import type { DockerWorkspace } from "./docker-workspace.ts";
import { gradingBase } from "./docker-workspace.ts";
import { VERIFIED_EVENT, isGradedAt } from "./facts.ts";
import type { VerifiedPayload } from "./facts.ts";
import { markQuarantined } from "./slot-quarantine.ts";
import { MIN_RESERVE_USD } from "../budget/index.ts";
import { VERSION_EVENT } from "./replan.ts";
import { contractNumber, mustContract } from "./contract-current.ts";
import { allowLines } from "./diff-facts.ts";
import type { ContractReview, EvaluatorPort, RunConfig, SpendGrant } from "./types.ts";

const MAX_SYSTEM_PROMPT_BYTES = 32 * 1024;
const STALL_MS = 10 * 60_000;


export type EvaluatorPortOptions = {
  cfg: RunConfig;
  git: ProjectGit;
  /** Fenced: the quarantine write goes through it. */
  store: FencedStore;
  dossier: Dossier;
  home: string;
  clock: () => Date;
  workspace: DockerWorkspace;
  baseReader: BaseReader;
  kitReader: BaseReader;
  /** The evaluator's model key. It goes to `evaluateHead` only (a file in the eval container's tmpfs): never an argument, a log, an event. */
  key: string;
  labels?: Readonly<Record<string, string>>;
  verifyImage?: string;
  /** Tells a person (stderr of the CLI). Called once per quarantine, after it is recorded. */
  notify: (line: CleanText) => void;
  /** Test seam: a fake evaluator CLI inside the real eval container (evaluateHead's `forTests`). Production passes nothing. */
  forTests?: EvaluateHeadInput["forTests"];
  /** Test seam: the docker-backed functions. */
  api?: Partial<{ evaluateHead: (i: EvaluateHeadInput) => Promise<EvaluateHeadResult>; ensureEvalImage: typeof ensureEvalImage; reviewContract: typeof reviewContract }>;
};

async function systemPromptAt(base: BaseReader): Promise<string> {
  const text = await base("AGENTS.md");
  return text === undefined ? "" : text.slice(0, MAX_SYSTEM_PROMPT_BYTES);
}

/**
 * The verify result of exactly this head, from the engine's own records. It must have passed, and must have been made under the
 * contract that is current now (a head verified before the last re-plan was not graded against this contract): otherwise the
 * evaluator is never started.
 */
function verifyOf(store: Store, dossier: Dossier, taskId: string, base: string, head: string): VerifyResult {
  const events = eventsInForce(store.listEvents(taskId));
  const v = events.filter((e) => e.type === VERIFIED_EVENT && isGradedAt(e.payload, base) && (e.payload as VerifiedPayload).sha === head).at(-1);
  if (v === undefined) throw new EvaluateFailure("checkout_refused", `no verify result is recorded for ${head.slice(0, 8)}: the evaluator is not started on an unverified head`);
  const p = v.payload as VerifiedPayload;
  if (!p.passed) throw new EvaluateFailure("checkout_refused", `verify did not pass for ${head.slice(0, 8)} (${p.reason.slice(0, 200)}): the evaluator is not started on a failed head`);
  const now = contractNumber(store, dossier, taskId);
  const version = events.filter((e) => e.type === VERSION_EVENT && (e.payload as { version: number }).version === now).at(-1);
  if (version !== undefined && version.seq > v.seq) {
    throw new EvaluateFailure("checkout_refused", `verify of ${head.slice(0, 8)} was made before contract version ${now} was agreed: the evaluator is not started`);
  }
  return p.result ?? { passed: true, tiers: [] };
}

/** An amount that the budget gate could not have reserved never starts a CLI (the CLI limit is exactly this amount). */
function assertSpendable(spend: SpendGrant): void {
  if (!(Number.isFinite(spend.budgetUsd) && spend.budgetUsd >= MIN_RESERVE_USD)) {
    throw new EvaluateFailure("budget_exceeded", `run ${spend.runId} has ${String(spend.budgetUsd)} USD to spend, under the minimum of ${MIN_RESERVE_USD}: no CLI is started`);
  }
}

/** The part of the test seam that a review takes (it starts no app). */
function reviewHooks(t: NonNullable<EvaluateHeadInput["forTests"]>): NonNullable<Parameters<typeof reviewContract>[0]["forTests"]> {
  return { ...(t.prepareArgv === undefined ? {} : { prepareArgv: t.prepareArgv }), ...(t.execFor === undefined ? {} : { execFor: t.execFor }), ...(t.walkLimits === undefined ? {} : { walkLimits: t.walkLimits }) };
}

/**
 * The evaluator the loop uses in production: one isolated `evaluateHead` per call, in the slot of the task, with the
 * app plan, the skill, the instruction text and the verify result all taken from base or from the engine's own records.
 * A removal that failed (`cleanupFailed`, on a result or on a failure) puts the slot in quarantine and tells a person.
 */
export function createEvaluatorPort(o: EvaluatorPortOptions): EvaluatorPort {
  const { cfg } = o;
  const spec = cfg.project.agents.evaluate;
  if (spec === undefined) throw new Error("agents.evaluate is missing");
  const identity = { runtime: spec.runtime, model: spec.model };
  const api = { evaluateHead, ensureEvalImage, reviewContract, ...o.api };
  let image: Promise<string> | undefined;
  const kit = loadEvaluatorKit(cfg.kitDir);

  const quarantine = (raw: string): void => {
    const reason = cleanFor({ agentEnv: { EVALUATOR_KEY: o.key } }, raw, 400, true);
    const taskId = cfg.task.task_id;
    markQuarantined(o.store, { projectId: cfg.project.id, slotId: o.workspace.slot.slotId, slotIndex: o.workspace.slotIndex, taskId, reason, at: o.clock() });
    o.notify(say`kiln: slot ${word(o.workspace.slot.slotId)} is in quarantine after an evaluation left resources behind (${cleanPlain(reason, 200)}); remove them by label kiln.slot, then clear the quarantine of the slot in the store\n`);
  };

  return {
    identity,
    async evaluate(req) {
      assertSpendable(req.spend);
      const { commands, workspace } = cfg.project;
      const skill = await loadSkill(o.baseReader, o.kitReader, "evaluate");
      image ??= api.ensureEvalImage({ ...(o.labels === undefined ? {} : { labels: o.labels }) });
      const timeoutMs = cfg.limits.stage_timeout_min * 60_000;
      const input: EvaluateHeadInput = {
        project: o.git, slot: await o.workspace.slotHandle(), image: await image, baseBranch: cfg.project.repo.base_branch, baseSha: req.baseSha, headSha: req.headSha,
        task: cfg.task, evaluator: identity, implementers: req.implementers, kit,
        app: {
          commands: { setupInstall: commands.setup_install, setupGenerate: commands.setup_generate, start: commands.start ?? "", healthcheck: commands.healthcheck ?? "" },
          ...gradingBase(cfg, o),
        },
        brief: {
          runId: req.label, attempt: req.attempt, contractMd: mustContract(o.store, o.dossier, cfg.task.task_id).md,
          verify: verifyOf(o.store, o.dossier, cfg.task.task_id, cfg.baseSha, req.headSha), skill: { path: skill.path, text: skill.text },
          ...(cfg.project.knowledge?.index === undefined ? {} : { knowledgeIndex: cfg.project.knowledge.index }),
          ...(req.diffFacts === undefined ? {} : { diffFacts: req.diffFacts }),
        },
        systemPrompt: await systemPromptAt(o.baseReader), apiKey: o.key, budgetUsd: req.spend.budgetUsd, timeoutMs, stallMs: Math.min(timeoutMs, STALL_MS),
        ...(o.forTests === undefined ? {} : { forTests: o.forTests }),
      };
      let r: EvaluateHeadResult;
      try {
        r = await api.evaluateHead(input);
      } catch (e) {
        if (e instanceof EvaluateFailure && e.cleanupFailed === true) quarantine(`${e.code}: ${e.message}`);
        throw e;
      }
      if (r.kind === "verdict" ? r.cleanupFailed : r.failure.cleanupFailed) quarantine(r.kind === "verdict" ? "the eval container, volume or files were not all removed" : `the app start (${r.failure.stage}) left resources behind`);
      return r;
    },
    async reviewContract(req) {
      assertSpendable(req.spend);
      image ??= api.ensureEvalImage({ ...(o.labels === undefined ? {} : { labels: o.labels }) });
      const timeoutMs = cfg.limits.stage_timeout_min * 60_000;
      const planner = cfg.project.agents.plan ?? cfg.project.agents.implement;
      let r: Awaited<ReturnType<typeof reviewContract>>;
      try {
        r = await api.reviewContract({
          project: o.git, slot: await o.workspace.slotHandle(), image: await image, baseBranch: cfg.project.repo.base_branch, baseSha: cfg.baseSha, task: cfg.task,
          contractMd: req.contractMd, evaluator: identity, planner: { runtime: planner.runtime, model: planner.model }, kit,
          systemPrompt: await systemPromptAt(o.baseReader), apiKey: o.key, budgetUsd: req.spend.budgetUsd, timeoutMs, stallMs: Math.min(timeoutMs, STALL_MS),
          allows: allowLines(req.plan).map((a) => `${a.step}: Allow: ${a.kind} ${a.path}`),
          ...(o.forTests === undefined ? {} : { forTests: reviewHooks(o.forTests) }),
        });
      } catch (e) {
        if (e instanceof EvaluateFailure && e.cleanupFailed === true) quarantine(`${e.code}: ${e.message}`);
        throw e;
      }
      if (r.cleanupFailed) quarantine("the contract review left its container, volume or files behind");
      return { decision: r.decision, objections: r.objections, cleanupFailed: r.cleanupFailed, ...(r.costUsd === undefined ? {} : { costUsd: r.costUsd }) };
    },
  };
}
