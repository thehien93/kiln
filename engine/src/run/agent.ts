import { cleanFor } from "./clean.ts";
import { throwIfAborted } from "./abort.ts";
import { aroundAgentRun } from "./dossier-guard.ts";
import { writeEvent } from "./state.ts";
import type { RunInput, RunResult } from "../adapters/agent/index.ts";
import { AGENT_EVENT } from "../checkpoint/index.ts";
import { tapExec } from "./agent-exec.ts";
import { allowedTools } from "./allowed-tools.ts";
import { runBudgetUsd } from "./limits.ts";
import type { RunDeps } from "./types.ts";

/** Lines of one run recorded as `agent.event` (the tail of the stream is what a crash handoff needs). */
export const MAX_EVENT_LINES = 20_000;
const MAX_LINE_CHARS = 1000;
const PLAN_DISALLOWED = ["Edit", "Write", "NotebookEdit"];

export type AgentRequest = { runId: number; label: string; brief: string; startedAt: number; stage?: "implement" | "plan" };

/**
 * Time left for the CLI: the stage timeout minus what this run already used (clone, setup, scan, HOME), so a
 * run cannot last close to twice the limit (owner note on PR #60). At least one second, so the adapter can
 * report `timed_out` instead of rejecting the input.
 */
export function remainingMs(stageTimeoutMin: number, startedAt: number, now: number): number {
  return Math.max(1000, stageTimeoutMin * 60_000 - Math.max(0, now - startedAt));
}

function recorder(d: RunDeps, runId: number): (line: string) => void {
  let n = 0;
  return (line) => {
    if (line === "" || n >= MAX_EVENT_LINES) return;
    n++;
    writeEvent(d, { taskId: d.cfg.task.task_id, runId, type: AGENT_EVENT, payload: cleanFor(d, line, MAX_LINE_CHARS) });
  };
}

/** Starts the agent with the brief on stdin, writing every stream line to the store while the run goes on. */
export async function runAgent(d: RunDeps, req: AgentRequest): Promise<RunResult> {
  const { project, task, limits } = d.cfg;
  const plan = req.stage === "plan";
  const spec = plan ? (project.agents.plan ?? project.agents.implement) : project.agents.implement;
  const ws = d.workspace.paths;
  const agent = d.makeAgent(tapExec(d.workspace.agentExec, recorder(d, req.runId)));
  const input: RunInput = {
    cwd: ws.cwd, brief: req.brief, stage: plan ? "plan" : "implement", model: spec.model, taskId: task.task_id, runId: req.label,
    schemaPath: spec.runtime === "claude" ? (plan ? d.hostPlanSchemaPath : d.hostSchemaPath) : (plan ? ws.planSchema : ws.schema), settingsPath: ws.settings,
    ...(plan ? { task } : {}),
    budgetUsd: runBudgetUsd(d.store, d.cfg, task.task_id, req.runId),
    timeoutMs: remainingMs(limits.stage_timeout_min, req.startedAt, d.now()),
    env: { ...d.agentEnv, HOME: ws.home, CODEX_HOME: ws.codexHome },
    ...(d.signal === undefined ? {} : { signal: d.signal }),
    // A planner only reads (the skill says so): no verify or setup command, and Edit and Write are denied on top of the kit settings that allow them.
    ...(spec.runtime === "claude" ? plan ? { allowedTools: allowedTools(), disallowedTools: PLAN_DISALLOWED } : { allowedTools: allowedTools({ verify: project.commands.verify, ...(project.commands.setup === undefined ? {} : { setup: project.commands.setup }) }) } : {}),
  };
  const result = await aroundAgentRun(d, { runId: req.runId, label: req.label }, (proof) => { proof.assertFor(req.runId); return agent.run(input, proof); });
  throwIfAborted(d);
  return result;
}
