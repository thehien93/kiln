import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ContractError, loadHandoff, loadPlan, loadProject, loadTask, loadVerifyResult } from "./index.ts";
import type { Handoff, Plan } from "./index.ts";
import { openSlot } from "../workspace/index.ts";

const spec = readFileSync(new URL("../../../docs/specs/2026-11-30-kiln-design.md", import.meta.url), "utf8");

/** First fenced block of `lang` after the heading that starts with `heading`. */
function specBlock(heading: string, lang: string): string {
  const at = spec.indexOf(`\n${heading}`);
  assert.ok(at >= 0, `heading ${heading} not found in spec`);
  const open = spec.indexOf("```" + lang + "\n", at);
  assert.ok(open >= 0, `no ${lang} block after ${heading}`);
  const start = open + lang.length + 4;
  return spec.slice(start, spec.indexOf("\n```", start));
}

function throwsContract(fn: () => unknown, code: string, pathPart?: string): ContractError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ContractError, `expected ContractError, got ${String(err)}`);
    assert.equal(err.code, code, err.message);
    assert.ok(err.issues.length > 0);
    for (const i of err.issues) assert.equal(typeof i.path, "string");
    if (pathPart !== undefined) assert.ok(err.issues.some((i) => i.path.includes(pathPart)), JSON.stringify(err.issues));
    return err;
  }
  assert.fail("expected a ContractError");
}

const projectYaml = specBlock("## 2. Project Contract", "yaml");
const withProject = (edit: (y: string) => string) => edit(projectYaml);

test("spec 2 project.yaml example validates", () => {
  const p = loadProject(projectYaml);
  assert.equal(p.id, "wedding-invite");
  assert.equal(p.commands.setup_install, "make -f Makefile setup-install");
  assert.equal(p.commands.setup_generate, "make -f Makefile setup-generate");
  assert.equal(p.agents.evaluate?.runtime, "claude");
});

test("spec 3 task.yaml example validates", () => {
  const t = loadTask(specBlock("## 3. Task Contract", "yaml"));
  assert.equal(t.task_id, "wedding-invite#142");
  assert.deepEqual(t.verification.required, ["V1", "V2", "V3", "V4"]);
});

test("spec 5.2 handoff example validates once its placeholders are filled in", () => {
  const raw = specBlock("### 5.2 Handoff Packet", "json").replace('"done | partial | blocked | replan"', '"done"');
  const { handoff: h } = loadHandoff(raw);
  assert.equal(h.blocker, null);
  assert.equal(h.stage, "implement");
});

test("project.yaml: id follows the workspace slot id rule, so '.' and '_' are rejected at load", () => {
  for (const bad of ["my.project", "my_project", "My-Project", "-lead", "a".repeat(42), "a b"]) {
    const err = throwsContract(() => loadProject(withProject((y) => y.replace(/^id: .*$/m, `id: "${bad}"`))), "schema_invalid", "/id");
    assert.ok(err.issues.some((i) => i.path.includes("/id") && /pattern/.test(i.message)), JSON.stringify(err.issues));
  }
  for (const good of ["wedding-invite", "a", "a".repeat(41), "0x-1"]) {
    assert.equal(loadProject(withProject((y) => y.replace(/^id: .*$/m, `id: "${good}"`))).id, good);
  }
});

test("project.yaml: id pattern accepts exactly what the workspace accepts as a project id", () => {
  for (const id of ["wedding-invite", "a", "a".repeat(41), "a".repeat(42), "my.project", "my_project", "A", "-a", "a-"]) {
    let schemaOk = true;
    try { loadProject(withProject((y) => y.replace(/^id: .*$/m, `id: "${id}"`))); } catch { schemaOk = false; }
    let slotOk = true;
    try { openSlot(id, "s1"); } catch { slotOk = false; }
    assert.equal(schemaOk, slotOk, `id ${JSON.stringify(id)}: contract=${schemaOk} workspace=${slotOk}`);
  }
});

test("project.yaml: setup_install and setup_generate are required", () => {
  throwsContract(() => loadProject(withProject((y) => y.replace(/^ {2}setup_install:.*\n/m, ""))), "schema_invalid", "/commands/setup_install");
  throwsContract(() => loadProject(withProject((y) => y.replace(/^ {2}setup_generate:.*\n/m, ""))), "schema_invalid", "/commands/setup_generate");
});

test("project.yaml: model default or missing is rejected", () => {
  throwsContract(() => loadProject(withProject((y) => y.replace("model: <codex-model-id> }\n  evaluate", "model: default }\n  evaluate"))), "model_default", "/agents/implement/model");
  throwsContract(() => loadProject(withProject((y) => y.replace("model: <claude-model-id>", "model: Default"))), "model_default", "/agents/evaluate/model");
  throwsContract(() => loadProject(withProject((y) => y.replace("{ runtime: claude, model: <claude-model-id> }", "{ runtime: claude }"))), "schema_invalid", "/agents/evaluate/model");
  throwsContract(() => loadProject(withProject((y) => y.replace("model: <claude-model-id>", 'model: ""'))), "schema_invalid", "/agents/evaluate/model");
});

test("project.yaml: evaluator with the same (runtime, model) as the implementer is rejected", () => {
  const same = withProject((y) => y.replace("{ runtime: claude, model: <claude-model-id> }", "{ runtime: codex, model: <codex-model-id> }"));
  throwsContract(() => loadProject(same), "evaluator_same_as_implementer", "/agents/evaluate");
  // same model name under another runtime is a different pair
  const other = withProject((y) => y.replace("{ runtime: claude, model: <claude-model-id> }", "{ runtime: claude, model: <codex-model-id> }"));
  loadProject(other);
});

test("project.yaml: planner may not equal evaluator (spec 6.1)", () => {
  const same = withProject((y) => y.replace("{ runtime: codex,  model: <codex-model-id> }    # planner", "{ runtime: claude, model: <claude-model-id> }    # planner"));
  throwsContract(() => loadProject(same), "planner_same_as_evaluator", "/agents/plan");
});

test("unknown field, wrong type and bad enum give typed errors with paths", () => {
  throwsContract(() => loadProject(`${projectYaml}\nsurprise: 1\n`), "schema_invalid", "/surprise");
  throwsContract(() => loadProject(withProject((y) => y.replace("max_attempts: 3", "max_attempts: three"))), "schema_invalid", "/limits/max_attempts");
  throwsContract(() => loadProject(withProject((y) => y.replace("kiln: 1", "kiln: 2"))), "schema_invalid", "/kiln");
  const task = specBlock("## 3. Task Contract", "yaml");
  throwsContract(() => loadTask(task.replace("type: bugfix", "type: magic")), "schema_invalid", "/type");
  throwsContract(() => loadTask(`${task}\nextra: x\n`), "schema_invalid", "/extra");
  throwsContract(() => loadTask(task.replace(/^acceptance_criteria:.*\n {2}- .*\n/m, "acceptance_criteria: []\n")), "schema_invalid", "/acceptance_criteria");
});

test("oversized input is rejected before parsing, for text and bytes", () => {
  throwsContract(() => loadProject("a".repeat(300_000)), "too_large");
  throwsContract(() => loadHandoff(new Uint8Array(300_000)), "too_large");
  throwsContract(() => loadTask(projectYaml, { maxBytes: 100 }), "too_large");
});

test("raw parser errors never escape", () => {
  throwsContract(() => loadProject("a: [unclosed"), "parse_error");
  throwsContract(() => loadProject("a: b: c"), "parse_error");
  throwsContract(() => loadProject(new Uint8Array([0xff, 0xfe, 0x00])), "invalid_encoding");
  throwsContract(() => loadHandoff("not json"), "not_json");
  throwsContract(() => loadHandoff('{"a": '), "parse_error");
  throwsContract(() => loadProject("- just\n- a list\n"), "schema_invalid");
  throwsContract(() => loadProject(""), "schema_invalid");
});

const handoff: Handoff = {
  task_id: "wedding-invite#142", run_id: "r-0004", stage: "implement", attempt: 1,
  agent: { runtime: "codex", model: "m" }, status: "partial", summary: "did a thing",
  completed_steps: ["plan#1"], next_steps: [], files_touched: [], decisions: [], dead_ends: [],
  notes: [], open_questions: [], blocker: null, verify_ref: null, context_pointers: [],
};

test("handoff: nullable fields, strict keys and cross-field rules", () => {
  assert.deepEqual(loadHandoff(JSON.stringify(handoff)), { handoff, dropped: [] });
  loadHandoff(JSON.stringify({ ...handoff, status: "blocked", blocker: "no creds" }));
  throwsContract(() => loadHandoff(JSON.stringify({ ...handoff, status: "blocked" })), "handoff_invalid", "/blocker");
  throwsContract(() => loadHandoff(JSON.stringify({ ...handoff, attempt: 0 })), "handoff_invalid", "/attempt");
  throwsContract(() => loadHandoff(JSON.stringify({ ...handoff, extra: 1 })), "schema_invalid", "/extra");
  const { blocker: _omitted, ...missing } = handoff;
  throwsContract(() => loadHandoff(JSON.stringify(missing)), "schema_invalid", "/blocker");
  throwsContract(() => loadHandoff(JSON.stringify({ ...handoff, status: "done | partial" })), "schema_invalid", "/status");
});

const task = loadTask(specBlock("## 3. Task Contract", "yaml"));
const plan: Plan = {
  task_id: "wedding-invite#142",
  definition_of_done: "emoji RSVP saved",
  steps: [
    { id: "plan#1", title: "repro", description: "write failing test" },
    { id: "plan#2", title: "fix", description: "utf8mb4" },
  ],
  ac_map: [{ ac_index: 1, verification: "e2e rsvp.spec.ts", step_ids: ["plan#1", "plan#2"] }],
};

test("plan: a valid plan loads against its task", () => {
  assert.deepEqual(loadPlan(JSON.stringify(plan), { task }), plan);
});

test("verify-result: loads; head_sha is not part of the schema", () => {
  const ok = { passed: true, tiers: [{ tier: "V1", status: "pass", duration_ms: 12 }, { tier: "V2", status: "skipped" }] };
  assert.equal(loadVerifyResult(JSON.stringify(ok)).tiers.length, 2);
  throwsContract(() => loadVerifyResult(JSON.stringify({ passed: false, tiers: [{ tier: "V9", status: "fail" }] })), "schema_invalid", "/tiers/0/tier");
  throwsContract(() => loadVerifyResult(JSON.stringify({ ...ok, head_sha: "a".repeat(40) })), "schema_invalid", "/head_sha");
});
