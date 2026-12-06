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
  const plan = loadPlan(planText, { task });
  const rendered = renderContract(task, plan, limits, { stepsPerRun });
  if (!rendered.ok) return { ok: false, rejections: rendered.rejections };
  freezeContract(dossier, plan, rendered.markdown);
  return { ok: true, plan };
}
