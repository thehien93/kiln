import assert from "node:assert/strict";
import { join } from "node:path";
import { Store } from "../store/index.ts";
import type { PrClient } from "../pr/index.ts";
import type { FakeGithub } from "../pr/test-fixtures.ts";
import { refTip } from "./facts.ts";
import { runTask } from "./loop.ts";
import type { FinalizeOnlyInput } from "./finalize-pass.ts";
import { REF, TASK_ID, handoffOf, makeEnv, resultOf } from "./test-kit.ts";
import type { Env, Options, Script } from "./test-kit.ts";

export const BRANCH = REF.replace("refs/heads/", "");
export const T0 = Date.parse("2026-12-06T10:00:00Z");
export const events = (e: Env, type: string) => e.store.listEvents(TASK_ID).filter((x) => x.type === type);

const open: { close(): void }[] = [];
export const closeAll = (): void => { for (const c of open.splice(0)) c.close(); };

/** GitHub holds the branch at what the engine's own git holds (the real push is not part of these tests). */
export function clientOf(e: Env, gh: FakeGithub, hooks: { afterCreate?: () => void; seen?: string[] } = {}): PrClient {
  const real = gh.client();
  return {
    ...real,
    listByBranch: async (b) => { hooks.seen?.push("list"); return await real.listByBranch(b); },
    branchHead: async () => {
      const tip = await refTip(e.git.engineGit, REF);
      if (tip !== null && !gh.branches.has(BRANCH)) gh.branches.set(BRANCH, tip);
      return gh.branches.get(BRANCH);
    },
    createDraft: async (i) => {
      const pr = await real.createDraft(i);
      hooks.afterCreate?.();
      return pr;
    },
  };
}

/** The loop ran to the accept and the engine died before the PR: the task is PR_OPEN, nothing was written for Finalize. */
export async function crashedAfterAccept(gh: FakeGithub, tweak?: (e: Env) => void, options: Options = {}): Promise<Env> {
  const e = await makeEnv({ steps: 3, ...options });
  open.push(e);
  const finishAll: Script = (i) => resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1", "plan#2", "plan#3"], status: "done" }) });
  e.script = finishAll;
  tweak?.(e);
  const died = async (): Promise<never> => { throw new TypeError("the engine died here"); };
  const c = clientOf(e, gh);
  e.deps.finalize = { client: { ...c, listByBranch: died, branchHead: died, createDraft: died }, knownSecrets: [] };
  await assert.rejects(runTask(e.deps), TypeError);
  assert.equal(e.store.getTask(TASK_ID)!.status, "PR_OPEN");
  return e;
}

/** What `kiln start` would build for the task: the same project, its own handle on the same database file (a second process), a client, a clock. */
export function passInput(e: Env, gh: FakeGithub, o: { clock?: () => Date; link?: (n: number) => Promise<void>; hooks?: Parameters<typeof clientOf>[2]; own?: Store } = {}): FinalizeOnlyInput {
  const store = o.own ?? Store.open(join(e.dir, "kiln.sqlite"), { clock: o.clock ?? (() => new Date(T0)) });
  if (o.own === undefined) open.push(store);
  return {
    cfg: e.deps.cfg, git: e.git, home: e.home, dossier: e.deps.dossier, agentEnv: e.deps.agentEnv, store, clock: o.clock ?? (() => new Date(T0)),
    activeSwitch: e.deps.activeSwitch,
    finalize: { client: clientOf(e, gh, o.hooks), knownSecrets: [], ...(o.link === undefined ? {} : { linkTracker: async (pr: { number: number }) => await o.link!(pr.number) }) },
  };
}
