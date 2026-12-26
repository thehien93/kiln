import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AppStartOptions } from "../evaluate/app.ts";
import { verifyGradedWith } from "../grader/verify.ts";
import { runGit } from "../git/index.ts";
import { cleanup, commitFiles, initBare, tmp } from "../git/test-helpers.ts";
import type { VerifyOptions } from "../verify/index.ts";
import type { Slot } from "../workspace/index.ts";
import { openRuntime } from "./runtime.ts";
import type { RuntimeOptions } from "./runtime.ts";
import { PASS } from "./test-kit.ts";

// workspace.services (#178): every consumer of the project's database is built by `openRuntime` from the config at BASE. Each test opens the
// runtime the way `kiln run` does, with the docker functions replaced, and looks at what the consumer was given.
const TEMPLATE = readFileSync(new URL("../../../kit/templates/.kiln/project.yaml", import.meta.url), "utf8").replace("id: replace-me", "id: demo").replace("REPLACE-WITH-CODEX-MODEL-ID", "gpt-5.1-codex").replace("REPLACE-WITH-CLAUDE-MODEL-ID", "claude-sonnet-4-5").replace(/^repo:.*$/m, "repo: { path: /x, base_branch: main }");
const withServices = (list: string): string => TEMPLATE.replace(/^ {2}rebuild:.*$/m, `  services: ${list}`);
const HEAD_YAML = (yaml: string): string => `${yaml}\n# the head changes the grader\n`;
const TASK = `task_id: "demo#1"\ntype: feature\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A\nverification:\n  required: [V1]\nreadiness: ready\n`;
const dirs: string[] = [];
after(() => cleanup(...dirs));

type Seen = { slotOptions: unknown[]; verifies: VerifyOptions[]; setups: VerifyOptions[]; apps: AppStartOptions[] };

async function open(yaml: string) {
  const root = await tmp();
  dirs.push(root);
  const source = await initBare(join(root, "source.git"));
  const base = await commitFiles(source, { "package.json": "{}\n", ".kiln": { "project.yaml": yaml } }, { branch: "main" });
  const head = await commitFiles(source, { "package.json": "{}\n", ".kiln": { "project.yaml": HEAD_YAML(yaml) } }, { parent: base, branch: "kiln/demo-1" });
  writeFileSync(join(root, "task.yaml"), TASK);
  const seen: Seen = { slotOptions: [], verifies: [], setups: [], apps: [] };
  const slot = { projectId: "demo", slotId: "s1", runner: { name: "r" }, key: "demo.s1" } as unknown as Slot;
  const runApi: NonNullable<RuntimeOptions["runApi"]> = {
    workspace: {
      destroySlot: async () => undefined,
      createSlot: async (o) => { seen.slotOptions.push(o); return slot; },
      grade: async (o) => await verifyGradedWith(o, async (r) => { seen.verifies.push(r); return PASS; }),
    },
    setupVerify: async (o) => { seen.setups.push(o); return { ...PASS, outcome: "passed", stage: "verify", logTail: "" }; },
    startApp: async (o) => { seen.apps.push(o); return { ok: true, app: { origin: "http://x", verifyId: "v", healthchecks: 1, stop: async () => true } }; },
  };
  const rt = await openRuntime({
    taskFile: join(root, "task.yaml"), repo: source, baseBranch: "main", home: join(root, "home"), env: { OPENAI_API_KEY: "k-0123456789", ANTHROPIC_API_KEY: "k-9876543210" },
    codexPricing: { inputPerMTok: 1, cachedInputPerMTok: 0.1, outputPerMTok: 2 }, runApi,
  });
  await runGit(["fetch", "--quiet", source, "refs/heads/kiln/demo-1:refs/heads/kiln/demo-1"], { gitDir: rt.deps.git.engineGit });
  return { rt, seen, head };
}

const SEQUENCE = [["make", "setup"], ["make", "setup-generate"], ["make", "start"], ["make", "healthcheck"]];

test("services: [postgres]: the slot, both graded runs, the setup runner and the app-setup runner each ask for a database", async () => {
  const { rt, seen, head } = await open(withServices("[postgres]"));
  try {
    await rt.deps.workspace.verify(head, "vtest-0020");
    assert.equal(seen.verifies.length, 2, "the head touches the grader, so the base version and the branch version both run");
    assert.deepEqual(seen.verifies.map((v) => v.database), [true, true], "each run asks for its own database");
    assert.deepEqual(seen.slotOptions.map((o) => (o as { database?: boolean }).database), [true], "the slot has its database service");
    await rt.deps.setupRunner!({ sha: head, commands: [["make", "setup-install"]] });
    assert.deepEqual(seen.setups.map((o) => o.database), [true], "the setup classification runs base with the same kind of database");
    await rt.deps.appSetupRunner!({ sha: head, commands: SEQUENCE });
    assert.deepEqual(seen.apps.map((o) => o.database), [true], "the app of the setup classification gets a database");
  } finally {
    rt.close();
  }
});

test("without services nothing asks for a database", async () => {
  const { rt, seen, head } = await open(withServices("[]"));
  try {
    await rt.deps.workspace.verify(head, "vtest-0021");
    await rt.deps.setupRunner!({ sha: head, commands: [["make", "setup-install"]] });
    await rt.deps.appSetupRunner!({ sha: head, commands: SEQUENCE });
    assert.equal(seen.verifies.length, 2);
    assert.deepEqual([...seen.verifies, ...seen.setups, ...seen.apps].map((o) => o.database), [undefined, undefined, undefined, undefined]);
    assert.deepEqual(seen.slotOptions.map((o) => (o as { database?: boolean }).database), [undefined]);
  } finally {
    rt.close();
  }
});
