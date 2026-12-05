import { loadPlan } from "../contract/index.ts";
import type { Plan, ResolvedLimits, Task } from "../contract/index.ts";
import { sanitize } from "./fence.ts";
import { checkPlanBudget } from "./plan-limits.ts";
import type { PlanLimitOptions, PlanRejection } from "./plan-limits.ts";

export type RenderContractResult = { ok: true; markdown: string } | { ok: false; rejections: PlanRejection[] };

/**
 * Ticket and plan text goes into a fenced block whose backtick fence is longer than any backtick run in the
 * text, so the text cannot close the block. Inside it, `#` headings, list items, tables and `<!-- -->` are plain
 * text and cannot look like the contract's own structure, which is only ever written outside a block.
 */
function block(text: string): string {
  const body = sanitize(text).trim();
  const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((r) => r.length));
  const ticks = "`".repeat(Math.max(3, longest + 1));
  return `${ticks}text\n${body}\n${ticks}`;
}

/**
 * Render contract.md from a plan and its task (spec 5.1, 6.1). The plan is validated against the task with
 * `loadPlan` first (a ContractError propagates), then checked against the step and cost limits of spec 6.1:
 * a refused plan comes back as typed `rejections` the planner can act on and no markdown is produced.
 * Pure and byte-stable: no clock, steps in plan order, acceptance criteria in task order. The structure
 * (headings, step ids, numbers) comes from the engine; every piece of free text sits in a `block`.
 */
export function renderContract(task: Task, plan: Plan, limits: ResolvedLimits, options: PlanLimitOptions = {}): RenderContractResult {
  const checked = loadPlan(JSON.stringify(plan), { task });
  const budget = checkPlanBudget(checked, limits, options);
  if (!budget.ok) return { ok: false, rejections: budget.rejections };

  const out: string[] = [`# Contract for ${checked.task_id}`, "", "## Definition of done", "", block(checked.definition_of_done), "", "## Steps", ""];
  checked.steps.forEach((s, i) => {
    out.push(`### Step ${i + 1}: \`${s.id}\``, "", block(`${s.title}\n\n${s.description}`), "");
  });
  out.push("## Acceptance criteria", "");
  const maps = [...checked.ac_map].sort((a, b) => a.ac_index - b.ac_index);
  task.acceptance_criteria.forEach((text, i) => {
    out.push(`### AC ${i + 1}`, "", block(text), "");
    const mine = maps.filter((m) => m.ac_index === i + 1);
    for (const m of mine) out.push("Check:", "", block(m.verification), "", `Steps: ${m.step_ids.map((id) => `\`${id}\``).join(", ")}`, "");
    if (mine.length === 0) out.push("Check: none mapped", "");
  });
  return { ok: true, markdown: `${out.join("\n").trimEnd()}\n` };
}
