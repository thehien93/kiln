import { loadPlan } from "../contract/index.ts";
import type { Plan, ResolvedLimits, Task } from "../contract/index.ts";
import { renderContract } from "../context/index.ts";
import type { PlanRejection } from "../context/index.ts";
import { freezeContract } from "../dossier/index.ts";
import type { Dossier } from "../dossier/index.ts";

export type FreezeResult = { ok: true; plan: Plan } | { ok: false; rejections: PlanRejection[] };

/**
 * The seam between a plan and the dossier: a plan that has been validated against its task (schema, size,
 * task id, every acceptance criterion mapped) is checked against the step and cost limits of spec 6.1, rendered
 * to `contract.md` and frozen. `kiln run --plan` calls it with a file; the planner stage (a separate issue)
 * calls it with the planner's output. Throws ContractError for a plan that is not valid, DossierError when a
 * different contract is already frozen (the contract is written once).
 */
export function freezePlan(dossier: Dossier, task: Task, planText: string | Uint8Array, limits: ResolvedLimits, stepsPerRun: number): FreezeResult {
  const c = checkPlan(task, planText, limits, stepsPerRun);
  if (!c.ok) return c;
  freezeContract(dossier, c.plan, c.markdown);
  return { ok: true, plan: c.plan };
}

export type CheckedPlan = { ok: true; plan: Plan; markdown: string } | { ok: false; rejections: PlanRejection[] };

/** Everything `freezePlan` checks, without writing: the evaluator reads the rendered contract before it is frozen (spec 6.1). */
export function checkPlan(task: Task, planText: string | Uint8Array, limits: ResolvedLimits, stepsPerRun: number): CheckedPlan {
  const plan = loadPlan(planText, { task });
  const rendered = renderContract(task, plan, limits, { stepsPerRun });
  return rendered.ok ? { ok: true, plan, markdown: rendered.markdown } : { ok: false, rejections: rendered.rejections };
}
