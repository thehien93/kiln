import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { loadProject } from "../contract/index.ts";
import { gitBaseReader } from "../context/index.ts";
import { cleanup, commitFiles, initBare, tmp } from "../git/test-helpers.ts";
import type { VerifyOptions } from "../verify/index.ts";
import type { Slot } from "../workspace/index.ts";
import { dockerWorkspace } from "./docker-workspace.ts";
import { makeEnv, PASS } from "./test-kit.ts";

/** The slot is gone at engine start (recoverCrashedRuns destroyed it): whatever method runs first must make it. */
async function setup() {
  const e = await makeEnv({ steps: 1 });
  const calls: string[] = [];
  const slot = { projectId: "proj", slotId: "s1", runner: { name: "r" }, key: "proj.s1" } as unknown as Slot;
  const ws = dockerWorkspace({
    cfg: e.deps.cfg, git: e.git, store: e.store, tmpDir: e.deps.tmpDir, clock: e.deps.clock, baseReader: e.deps.baseReader, slotId: "s1", slotEnv: {}, allowlist: [],
    api: {
      destroySlot: async () => void calls.push("destroy"),
      createSlot: async () => { calls.push("create"); return slot; },
      verifyHead: async (o) => { calls.push(`verify:${o.slot === slot}`); return PASS; },
    },
  });
  return { e, calls, ws };
}

test("verify as the first call after a restart makes the slot instead of failing", async () => {
  const { e, calls, ws } = await setup();
  await ws.verify("a".repeat(40), "vtest-0001");
  assert.deepEqual(calls, ["destroy", "create", "verify:true"]);
  await ws.verify("b".repeat(40), "vtest-0002");
  assert.deepEqual(calls.slice(3), ["verify:true"], "the slot is made once");
  await ws.destroy();
  assert.equal(calls.at(-1), "destroy");
  e.close();
});

test("destroy with no slot made does nothing, and the next call makes one again", async () => {
  const { e, calls, ws } = await setup();
  await ws.destroy();
  assert.deepEqual(calls, []);
  await ws.verify("a".repeat(40), "vtest-0003");
  assert.deepEqual(calls, ["destroy", "create", "verify:true"]);
  e.close();
});

// Spec 7.4 step 1: the allowlist is read from `.kiln/project.yaml` at BASE. The workspace is given the project that was loaded at base
// (runtime.ts: gitBaseReader), so a head that edits its own project.yaml changes nothing; the control reads the same file at the head.
const TEMPLATE = readFileSync(new URL("../../../kit/templates/.kiln/project.yaml", import.meta.url), "utf8").replace("id: replace-me", "id: proj");
const withRebuild = (list: string): string => TEMPLATE.replace(/^ {2}rebuild:.*$/m, `  rebuild: { manager: pnpm, packages: ${list} }`);
const dirs: string[] = [];
after(() => cleanup(...dirs));

async function graded(baseYaml: string, headYaml: string): Promise<{ given: VerifyOptions; atHead: unknown }> {
  const root = await tmp();
  dirs.push(root);
  const gitDir = await initBare(join(root, "engine.git"));
  const base = await commitFiles(gitDir, { ".kiln": { "project.yaml": baseYaml } });
  const head = await commitFiles(gitDir, { ".kiln": { "project.yaml": headYaml } }, { parent: base, branch: "kiln/demo-1" });
  const read = async (sha: string) => loadProject((await (await gitBaseReader(gitDir, sha))(".kiln/project.yaml"))!);
  const e = await makeEnv({ steps: 1 });
  let given: VerifyOptions | undefined;
  const slot = { projectId: "proj", slotId: "s1", runner: { name: "r" }, key: "proj.s1" } as unknown as Slot;
  const ws = dockerWorkspace({
    cfg: { ...e.deps.cfg, project: await read(base) }, git: e.git, store: e.store, tmpDir: e.deps.tmpDir, clock: e.deps.clock, baseReader: e.deps.baseReader, slotId: "s1", slotEnv: {}, allowlist: [],
    api: { destroySlot: async () => undefined, createSlot: async () => slot, verifyHead: async (o) => { given = o; return PASS; } },
  });
  try {
    await ws.verify(head, "vtest-0004");
  } finally {
    e.close();
  }
  assert.ok(given !== undefined, "verifyHead was called");
  return { given, atHead: (await read(head)).workspace?.rebuild };
}

test("a head that adds a package to its own project.yaml does not get it built: the list comes from base", async () => {
  const r = await graded(withRebuild('["esbuild"]'), withRebuild('["esbuild", "evil-pkg"]'));
  assert.deepEqual(r.atHead, { manager: "pnpm", packages: ["esbuild", "evil-pkg"] }, "control: the head's own file does say so");
  assert.deepEqual(r.given.rebuild, { manager: "pnpm", packages: ["esbuild"] });
});

test("a head that adds a rebuild list to a base that has none gets no package built", async () => {
  const r = await graded(TEMPLATE.replace(/^ {2}rebuild:.*$/m, ""), withRebuild('["evil-pkg"]'));
  assert.deepEqual(r.atHead, { manager: "pnpm", packages: ["evil-pkg"] }, "control: the head's own file does say so");
  assert.equal(r.given.rebuild, undefined, "a missing field at base means that no package is built");
  assert.equal("rebuild" in r.given, false);
});

test("an empty list at base is passed on as it is: nothing to build", async () => {
  const r = await graded(withRebuild("[]"), withRebuild('["evil-pkg"]'));
  assert.deepEqual(r.given.rebuild, { manager: "pnpm", packages: [] });
});
