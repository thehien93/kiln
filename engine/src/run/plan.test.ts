import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ContractError, resolveLimits } from "../contract/index.ts";
import { DossierError, initDossier, readPlan } from "../dossier/index.ts";
import { PassThrough } from "node:stream";
import { remainingMs } from "./agent.ts";
import { tapExec } from "./agent-exec.ts";
import { freezePlan } from "./plan.ts";
import { TASK, TASK_ID, planWith } from "./test-kit.ts";

const YAML = `task_id: "${TASK_ID}"\ntype: feature\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A one\n  - A two\nverification:\n  required: [V1]\nreadiness: ready\n`;
const limits = resolveLimits({});
const fresh = () => initDossier(mkdtempSync(join(tmpdir(), "kiln-plan-")), "proj", YAML).dossier;

test("a valid plan is frozen: plan.json and contract.md exist and the plan reads back", () => {
  const d = fresh();
  const r = freezePlan(d, TASK, JSON.stringify(planWith(3)), limits, 3);
  assert.equal(r.ok, true);
  assert.equal(readPlan(d)?.steps.length, 3);
  assert.match(readFileSync(join(d.root, "contract.md"), "utf8"), /plan#3/);
});

test("a plan for another task is refused before anything is written", () => {
  const d = fresh();
  const other = { ...planWith(2), task_id: "proj#2" };
  assert.throws(() => freezePlan(d, TASK, JSON.stringify(other), limits, 3), ContractError);
  assert.equal(readPlan(d), undefined);
});

test("a plan that is not JSON, or does not fit the schema, is refused", () => {
  const d = fresh();
  assert.throws(() => freezePlan(d, TASK, "not json", limits, 3), ContractError);
  assert.throws(() => freezePlan(d, TASK, JSON.stringify({ task_id: TASK_ID }), limits, 3), ContractError);
});

test("a plan with more steps than spec 6.1 allows comes back as rejections, not as a contract", () => {
  const d = fresh();
  const r = freezePlan(d, TASK, JSON.stringify(planWith(40)), limits, 3);
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.rejections[0]?.code, "too_many_steps");
  assert.equal(readPlan(d), undefined);
});

test("the contract is written once: a different plan afterwards is refused", () => {
  const d = fresh();
  freezePlan(d, TASK, JSON.stringify(planWith(3)), limits, 3);
  assert.equal(freezePlan(d, TASK, JSON.stringify(planWith(3)), limits, 3).ok, true, "the same plan again is fine");
  assert.throws(() => freezePlan(d, TASK, JSON.stringify(planWith(4)), limits, 3), DossierError);
});

test("the time already used is taken off the stage timeout, never below one second", () => {
  assert.equal(remainingMs(60, 0, 0), 3_600_000);
  assert.equal(remainingMs(60, 0, 600_000), 3_000_000);
  assert.equal(remainingMs(1, 0, 90_000), 1000);
});

test("tapExec passes the bytes through unchanged and reports every line, also a last line without newline", async () => {
  const out = new PassThrough();
  const lines: string[] = [];
  const inner = async () => ({ stdout: out, stderr: new PassThrough(), exit: Promise.resolve({ code: 0, signal: null }), kill: () => undefined });
  const h = await tapExec(inner, (l) => lines.push(l))({ argv: ["x"], env: {}, stdin: "" });
  out.write('{"a":1}\n{"b"');
  out.end(':2}');
  const seen: Buffer[] = [];
  for await (const c of h.stdout) seen.push(Buffer.from(c));
  assert.equal(Buffer.concat(seen).toString(), '{"a":1}\n{"b":2}');
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
});

test("HOME files: a project override of a skill at base replaces the kit copy, so HOME matches the brief", async () => {
  const { homeFilesFor } = await import("./home.ts");
  const { KIT } = await import("./test-kit.ts");
  const base = async (p: string): Promise<string | undefined> => (p === ".kiln/skills/execute/SKILL.md" ? "project override\n" : undefined);
  const files = await homeFilesFor("claude", base, KIT);
  assert.equal(files.find((f) => f.path === ".claude/skills/execute/SKILL.md")?.content, "project override\n");
  assert.notEqual(files.find((f) => f.path === ".claude/skills/plan/SKILL.md")?.content, "project override\n");
  assert.ok(files.some((f) => f.path === ".claude/settings.json") && files.some((f) => f.path === "handoff.schema.json"));
  const codex = await homeFilesFor("codex", base, KIT);
  assert.equal(codex.find((f) => f.path === "skills/execute/SKILL.md")?.content, "project override\n");
});
