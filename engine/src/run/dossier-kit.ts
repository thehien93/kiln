import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRunner, RunInput, RunResult } from "../adapters/agent/index.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import { openRuntime } from "./runtime.ts";
import type { Runtime } from "./runtime.ts";
import { handoffOf, resultOf } from "./test-kit.ts";
import type { Workspace } from "./types.ts";

export const PROJECT = `kiln: 1
id: krun
repo: { path: /x, base_branch: main }
commands: { setup_install: make -f Makefile setup-install, setup_generate: make -f Makefile setup-generate, start: make start, healthcheck: make health, verify: scripts/verify }
workspace: { ports: { app: 3000 } }
agents: { implement: { runtime: claude, model: claude-opus-4-5 }, evaluate: { runtime: claude, model: claude-sonnet-4-5 } }
`;
export const TASK_ID = "krun#1";
export const TASK_YAML = `task_id: "${TASK_ID}"\ntype: feature\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A one\n  - A two\nverification:\n  required: [V1]\nreadiness: ready\n`;
export const PLAN = {
  task_id: TASK_ID, definition_of_done: "Done.", steps: [{ id: "plan#1", title: "Step 1", description: "do it" }, { id: "plan#2", title: "Step 2", description: "do it" }],
  ac_map: [{ ac_index: 1, verification: "test", step_ids: ["plan#1"] }, { ac_index: 2, verification: "test", step_ids: ["plan#2"] }],
};

/** The outer edge only: no container. The workspace can prepare and nothing else; a run that is not stopped by the guard fails loudly at `checkpoint`. */
export type Hooks = { prepare?: (n: number) => void; checkpoint?: () => Promise<never> };
export const stubWorkspace = (hooks: Hooks): Workspace => {
  let prepared = 0;
  const nope = (what: string) => async (): Promise<never> => { throw new Error(`the stub workspace has no ${what}`); };
  return {
    slot: { projectId: "krun", slotId: "s1" }, agentExec: () => { throw new Error("the fake agent does not use exec"); },
    paths: { cwd: "/work", settings: "/home/kiln/.claude/settings.json", schema: "/home/kiln/handoff.schema.json", planSchema: "/home/kiln/plan.schema.json", home: "/home/kiln", codexHome: "/home/kiln/.codex" },
    prepare: async () => { hooks.prepare?.(++prepared); return { ok: true, steps: ["kill", "setup", "kill", "home", "scan"], restored: [] }; },
    changedFiles: async () => [], checkpoint: async () => { if (hooks.checkpoint !== undefined) return await hooks.checkpoint(); throw new Error("the stub workspace has no checkpoint"); }, push: nope("push"), verify: nope("verify"), destroy: async () => undefined,
  };
};

export type Rig = {
  rt: Runtime; dossierRoot: string; home: string; taskFile: string; repo: string; cleanup: () => Promise<void>; close: () => void;
  /** What the stub workspace does when the loop uses it: `prepare` runs before every agent spawn, `checkpoint` after the agent. */
  hooks: Hooks;
  /** What the fake agent does while it "runs": it gets the input, may touch the dossier, and answers. */
  agent: { run: (input: RunInput, n: number) => RunResult | Promise<RunResult> };
  calls: RunInput[];
  reopen: () => Promise<Rig>;
};

/** `openRuntime` on a real project fixture (the production composition), with only the container edge replaced: the workspace and the agent. */
export async function rig(o: { home?: string; dir?: string; noPlan?: boolean } = {}): Promise<Rig> {
  const fixture = await buildFixture({ ".kiln/project.yaml": PROJECT });
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "kiln-dossier-"));
  const taskFile = join(dir, "task.yaml");
  writeFileSync(taskFile, TASK_YAML);
  const planFile = join(dir, "plan-input.txt");
  writeFileSync(planFile, JSON.stringify(PLAN));
  const home = o.home ?? join(dir, "home");
  mkdirSync(home, { recursive: true });
  const calls: RunInput[] = [];
  const script: Rig["agent"] = { run: (input) => resultOf({ handoff: handoffOf(input, { completed_steps: ["plan#1"] }) }) };
  const rt = await openRuntime({
    taskFile, ...(o.noPlan === true ? {} : { planFile }), repo: fixture.project.engineGit, baseBranch: "main", home, env: { ANTHROPIC_API_KEY: "k-0123456789" },
    recoverSlots: { list: async () => [], destroy: async () => undefined },
  });
  const hooks: Hooks = {};
  rt.deps.workspace = stubWorkspace(hooks);
  rt.deps.sleep = async () => undefined;
  const runner = (): AgentRunner => ({ runtime: "claude", run: async (input) => { calls.push(input); return await script.run(input, calls.length); } });
  rt.deps.makeAgent = runner;
  let closed = false;
  const close = (): void => { if (!closed) rt.close(); closed = true; };
  const r: Rig = {
    rt, dossierRoot: rt.deps.dossier.root, home, taskFile, repo: fixture.project.engineGit, agent: script, calls, hooks, close,
    cleanup: async () => { close(); await fixture.cleanup(); },
    reopen: async () => { close(); return await rig({ home, dir, ...(o.noPlan === true ? { noPlan: true } : {}) }); },
  };
  return r;
}

export const filesUnder = (root: string): string[] => readdirSync(root, { recursive: true }).map(String).sort();
