import assert from "node:assert/strict";
import { fakeAppToken } from "../publish/fixtures/app-token.ts";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  ContractError, DEFAULT_LIMITS, findWritableGuardrailConflicts, loadHandoff, loadPlan, loadProject, loadTask,
  loadVerifyResult, requiredTiersPassed, resolveLimits,
} from "./index.ts";
import type { Handoff, Plan, Task, VerifyResult } from "./index.ts";
import { MAX_DEPTH, parseUntrusted } from "./parse.ts";

const spec = readFileSync(new URL("../../../docs/specs/2026-11-30-kiln-design.md", import.meta.url), "utf8");
function block(heading: string): string {
  const open = spec.indexOf("```yaml\n", spec.indexOf(`\n${heading}`));
  const start = open + 8;
  return spec.slice(start, spec.indexOf("\n```", start));
}
const projectYaml = block("## 2. Project Contract");
const taskYaml = block("## 3. Task Contract");

function expect(fn: () => unknown, code: string, pathPart?: string): ContractError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ContractError, `expected ContractError, got ${String(err)}`);
    assert.equal(err.code, code, err.message + JSON.stringify(err.issues));
    if (pathPart !== undefined) assert.ok(err.issues.some((i) => i.path.includes(pathPart)), JSON.stringify(err.issues));
    return err;
  }
  assert.fail("expected a ContractError");
}

// 1. paths -------------------------------------------------------------------------------------
test("loadProject validates writable_paths, dependency_paths and knowledge.index without guardrail globs", () => {
  const withWritable = (v: string) => projectYaml.replace("writable_paths: [test-results/,", `writable_paths: [${v}, test-results/,`);
  for (const bad of ["/etc", "../x", "a/../b", "~/x", "C:/x", ".", "a\\\\b"]) {
    expect(() => loadProject(withWritable(`"${bad}"`)), "invalid_path", "/workspace/writable_paths/0");
  }
  for (const glob of ["a*", "a?", "a[b]", "a{b,c}", "!a"]) {
    expect(() => loadProject(withWritable(`"${glob}"`)), "invalid_path", "/workspace/writable_paths/0");
  }
  expect(() => loadProject(projectYaml.replace("dependency_paths: [node_modules/]", "dependency_paths: [../node_modules]")), "invalid_path", "/workspace/dependency_paths/0");
  expect(() => loadProject(projectYaml.replace("dependency_paths: [node_modules/]", 'dependency_paths: ["node_modules/*"]')), "invalid_path", "/workspace/dependency_paths/0");
  expect(() => loadProject(projectYaml.replace("index: AGENTS.md", 'index: "/AGENTS.md"')), "invalid_path", "/knowledge/index");
  expect(() => loadProject(projectYaml.replace("index: AGENTS.md", 'index: "../AGENTS.md"')), "invalid_path", "/knowledge/index");
  loadProject(projectYaml); // the spec example is fine
});

test("guardrail glob comparison is case-insensitive", () => {
  const c = (w: string, g: string) => findWritableGuardrailConflicts([w], [g]).length > 0;
  assert.ok(c(".GitHub/workflows/", ".github/**"));
  assert.ok(c("Scripts/", "scripts/verify"));
  assert.ok(c("tsconfig.BASE.json", "tsconfig*.json"));
  assert.ok(c("packages/ESLint-Config/", "packages/eslint-config/**"));
  assert.ok(c("a/.CLAUDE/", "**/.claude/**"));
  assert.ok(!c("scriptsx/", "scripts/**"));
});

// 2. handoff -----------------------------------------------------------------------------------
const handoff: Handoff = {
  task_id: "wedding-invite#142", run_id: "r-0004", stage: "implement", attempt: 2,
  agent: { runtime: "codex", model: "m" }, status: "partial", summary: "did a thing\nsecond line",
  completed_steps: ["plan#1", "plan#2"], next_steps: [], files_touched: ["src/a.ts", "app/[id]/page.tsx"], decisions: [], dead_ends: [],
  notes: [], open_questions: [], blocker: null, verify_ref: "evidence/run-0004/verify.json", context_pointers: ["docs/a.md"],
};
const loadFull = (patch: Partial<Handoff> | Record<string, unknown>, opts = {}) => loadHandoff(JSON.stringify({ ...handoff, ...patch }), opts);
const load = (patch: Partial<Handoff> | Record<string, unknown>, opts = {}) => loadFull(patch, opts).handoff;

test("handoff: completed_steps shape and uniqueness", () => {
  load({});
  expect(() => load({ completed_steps: ["plan#0"] }), "handoff_invalid", "/completed_steps/0");
  expect(() => load({ completed_steps: ["plan#1, plan#2"] }), "handoff_invalid", "/completed_steps/0");
  expect(() => load({ completed_steps: ["step 1"] }), "handoff_invalid", "/completed_steps/0");
  expect(() => load({ completed_steps: ["plan#1", "plan#1"] }), "handoff_invalid", "/completed_steps/1");
});

test("handoff: task_id and run_id shapes, and expected ids", () => {
  expect(() => load({ task_id: "nope" }), "handoff_invalid", "/task_id");
  expect(() => load({ task_id: "x#1\nKiln-Step: plan#9" }), "handoff_invalid", "/task_id");
  for (const run_id of ["a/b", "a..b", "..", "", "r 1", "r-1\n", "x".repeat(65), "-r1"]) {
    expect(() => load({ run_id }), "handoff_invalid", "/run_id");
  }
  load({}, { expectedTaskId: "wedding-invite#142", expectedRunId: "r-0004" });
  expect(() => load({}, { expectedTaskId: "wedding-invite#143" }), "handoff_invalid", "/task_id");
  expect(() => load({}, { expectedRunId: "r-0005" }), "handoff_invalid", "/run_id");
});

test("handoff: unusable informational paths are dropped and reported, not fatal", () => {
  for (const field of ["files_touched", "context_pointers"] as const) {
    const bad = ["../x", "/etc/passwd", "a/../../b", "a\\b", "", "bad\nname"];
    const r = loadFull({ [field]: ["keep/me.ts", ...bad] });
    assert.deepEqual(r.handoff[field], ["keep/me.ts"]);
    assert.deepEqual(r.dropped.map((d) => d.field), bad.map(() => field));
    assert.equal(r.dropped[0]?.value, "../x");
  }
  const r = loadFull({ verify_ref: "../verify.json" });
  assert.equal(r.handoff.verify_ref, null);
  assert.deepEqual(r.dropped.map((d) => [d.field, d.value]), [["verify_ref", "../verify.json"]]);
  assert.equal(loadFull({ verify_ref: "/abs/verify.json" }).handoff.verify_ref, null);
});

test("handoff: absolute paths under workspaceDir become relative", () => {
  const r = loadFull(
    { files_touched: ["/work/ws/src/a.ts", "/work/ws/../etc/x", "/work/wsx/b.ts", "/work/ws"], context_pointers: ["/work/ws/docs/a.md"], verify_ref: "/work/ws/evidence/v.json" },
    { workspaceDir: "/work/ws/" },
  );
  assert.deepEqual(r.handoff.files_touched, ["src/a.ts"]);
  assert.deepEqual(r.handoff.context_pointers, ["docs/a.md"]);
  assert.equal(r.handoff.verify_ref, "evidence/v.json");
  assert.deepEqual(r.dropped.map((d) => d.value), ["/work/ws/../etc/x".slice(0), "/work/wsx/b.ts", "/work/ws"].map((v) => v));
});

test("handoff: the input is not mutated and a new object is returned", () => {
  const input = { ...handoff, summary: "a\r\nb", files_touched: ["/x"] };
  const text = JSON.stringify(input);
  const r = loadHandoff(text);
  assert.notEqual(r.handoff.files_touched, input.files_touched);
  assert.equal(input.summary, "a\r\nb");
  assert.deepEqual(input.files_touched, ["/x"]);
  assert.equal(r.handoff.summary, "a\nb");
});

test("handoff: attempt is a sane positive integer", () => {
  for (const attempt of [0, -1, 101, 1e9]) expect(() => load({ attempt }), "handoff_invalid", "/attempt");
  expect(() => load({ attempt: 1.5 }), "schema_invalid", "/attempt");
  load({ attempt: 100 });
});

test("handoff: blocked needs a blocker, done needs blocker null", () => {
  expect(() => load({ status: "blocked", blocker: null }), "handoff_invalid", "/blocker");
  expect(() => load({ status: "blocked", blocker: "  " }), "handoff_invalid", "/blocker");
  expect(() => load({ status: "blocked", blocker: "" }), "handoff_invalid", "/blocker");
  expect(() => load({ status: "blocked", blocker: "\u001b[0m \n" }), "handoff_invalid", "/blocker");
  expect(() => load({ status: "done", blocker: "still stuck" }), "handoff_invalid", "/blocker");
  assert.equal(load({ status: "done", blocker: "" }).blocker, null); // empty counts as null before the rules run
  assert.equal(load({ status: "done", blocker: " \t\n" }).blocker, null);
  assert.equal(load({ status: "partial", blocker: "  " }).blocker, null);
  load({ status: "blocked", blocker: "needs a human" });
  load({ status: "done", blocker: null });
});

test("handoff: control characters stay fatal where they can reach a trailer", () => {
  for (const bad of ["a\nb", "a\rb", "a\u0000b", "a\u001bb", "a\u2028b", "a\u0085b"]) {
    expect(() => load({ run_id: bad }), "handoff_invalid", "/run_id");
    expect(() => load({ task_id: `x#1${bad}` }), "handoff_invalid", "/task_id");
    expect(() => load({ completed_steps: [bad] }), "handoff_invalid", "/completed_steps/0");
    expect(() => load({ agent: { runtime: "codex", model: bad } }), "handoff_invalid", "/agent/model");
  }
});

test("handoff: free text is normalized, not rejected", () => {
  const h = load({
    summary: "line1\r\nline2\rline3\tx\u001b[31mred\u001b[0m\u0000\u0007 \u001b]0;title\u0007end",
    notes: ["multi\nline", "bell\u0007"],
    open_questions: ["q\u001b[1mbold\u001b[0m"],
    decisions: [{ what: "w\r\nx", why: "y\u0000" }],
    dead_ends: [{ tried: "t\u0085", why_failed: "f\r" }],
    blocker: "stuck\r\non x",
    status: "blocked",
  });
  assert.equal(h.summary, "line1\nline2\nline3\txred end");
  assert.deepEqual(h.notes, ["multi\nline", "bell"]);
  assert.deepEqual(h.open_questions, ["qboldq".slice(0, 1) + "bold"]);
  assert.deepEqual(h.decisions, [{ what: "w\nx", why: "y" }]);
  assert.deepEqual(h.dead_ends, [{ tried: "t", why_failed: "f\n" }]);
  assert.equal(h.blocker, "stuck\non x");
});

test("handoff: next_steps lines are joined with a space", () => {
  const h = load({ next_steps: ["plan#4: add test\n  for 255 chars\r\nname", "x\u001b[0m\ty", "\n"] });
  assert.deepEqual(h.next_steps, ["plan#4: add test for 255 chars name", "x y", ""]);
});

// 3. verify result -----------------------------------------------------------------------------
test("verify-result: passed must agree with the tiers; tiers are unique", () => {
  const v = (passed: boolean, tiers: { tier: string; status: string }[]) => loadVerifyResult(JSON.stringify({ passed, tiers }));
  v(true, [{ tier: "V1", status: "pass" }, { tier: "V2", status: "skipped" }]);
  v(false, [{ tier: "V1", status: "pass" }, { tier: "V2", status: "fail" }]);
  expect(() => v(true, [{ tier: "V1", status: "pass" }, { tier: "V2", status: "fail" }]), "verify_inconsistent", "/passed");
  expect(() => v(true, []), "verify_inconsistent", "/passed");
  expect(() => v(true, [{ tier: "V1", status: "skipped" }]), "verify_inconsistent", "/passed");
  // passed: false is always accepted, even with no tiers (the script may crash before the first one)
  v(false, []);
  v(false, [{ tier: "V1", status: "pass" }]);
  v(false, [{ tier: "V1", status: "skipped" }]);
  expect(() => v(false, [{ tier: "V1", status: "fail" }, { tier: "V1", status: "fail" }]), "verify_inconsistent", "/tiers");
  expect(() => loadVerifyResult('{"passed":true,"tiers":[{"tier":"V1","status":"pass"}],"head_sha":"abc"}'), "schema_invalid", "/head_sha");
});

test("requiredTiersPassed: every required tier present and passing", () => {
  const r: VerifyResult = { passed: false, tiers: [{ tier: "V1", status: "pass" }, { tier: "V2", status: "skipped" }, { tier: "V3", status: "fail" }] };
  assert.equal(requiredTiersPassed(r, ["V1"]), true);
  assert.equal(requiredTiersPassed(r, ["V1", "V2"]), false); // skipped is not a pass
  assert.equal(requiredTiersPassed(r, ["V1", "V3"]), false);
  assert.equal(requiredTiersPassed(r, ["V4"]), false); // absent
});

// 4. plan --------------------------------------------------------------------------------------
const task: Task = loadTask(taskYaml.replace(/^acceptance_criteria:.*\n {2}- .*\n/m, "acceptance_criteria:\n  - first\n  - second\n"));
const plan: Plan = {
  task_id: task.task_id,
  definition_of_done: "done",
  steps: [{ id: "plan#1", title: "a", description: "b" }, { id: "plan#2", title: "c", description: "d" }],
  ac_map: [{ ac_index: 1, verification: "v", step_ids: ["plan#1"] }, { ac_index: 2, verification: "v", step_ids: ["plan#1", "plan#2"] }],
};
const lp = (patch: Partial<Plan> | Record<string, unknown>) => loadPlan(JSON.stringify({ ...plan, ...patch }), { task });

test("plan: checked against the task", () => {
  assert.deepEqual(lp({}), plan);
  expect(() => lp({ task_id: "other#1" }), "plan_invalid", "/task_id");
  expect(() => lp({ ac_map: [plan.ac_map[0]] }), "plan_invalid", "/ac_map"); // criterion 2 uncovered
  expect(() => lp({ ac_map: [plan.ac_map[0], plan.ac_map[0], plan.ac_map[1]] }), "plan_invalid", "/ac_map/1/ac_index"); // covered twice
  expect(() => lp({ ac_map: [plan.ac_map[0], { ...plan.ac_map[1], ac_index: 3 }] }), "plan_invalid", "/ac_map/1/ac_index");
  expect(() => lp({ ac_map: [plan.ac_map[0], { ...plan.ac_map[1], ac_index: 0 }] }), "plan_invalid", "/ac_map/1/ac_index");
  expect(() => lp({ ac_map: [{ ...plan.ac_map[0], step_ids: [] }, plan.ac_map[1]] }), "plan_invalid", "/ac_map/0/step_ids");
  expect(() => lp({ ac_map: [{ ...plan.ac_map[0], step_ids: ["plan#7"] }, plan.ac_map[1]] }), "plan_invalid", "/ac_map/0/step_ids/0");
  expect(() => lp({ ac_map: [{ ...plan.ac_map[0], step_ids: ["plan#1", "plan#1"] }, plan.ac_map[1]] }), "plan_invalid", "/ac_map/0/step_ids/1");
  expect(() => loadPlan(JSON.stringify({ ...plan, ac_map: [{ criterion: "x", verification: "v", step_ids: ["plan#1"] }] }), { task }), "schema_invalid");
});

test("plan: step ids run plan#1.. without gaps; no empty text; at most 100 steps", () => {
  const steps = (ids: string[]) => ids.map((id) => ({ id, title: "t", description: "d" }));
  expect(() => lp({ steps: steps(["plan#2", "plan#3"]) }), "plan_invalid", "/steps/0/id");
  expect(() => lp({ steps: steps(["plan#1", "plan#3"]) }), "plan_invalid", "/steps/1/id");
  expect(() => lp({ steps: steps(["plan#1", "plan#1"]) }), "plan_invalid", "/steps/1/id");
  expect(() => lp({ steps: steps(["plan#1", "step 2"]) }), "plan_invalid", "/steps/1/id");
  expect(() => lp({ steps: [] }), "plan_invalid", "/steps");
  expect(() => lp({ definition_of_done: "  " }), "plan_invalid", "/definition_of_done");
  expect(() => lp({ steps: [{ id: "plan#1", title: "", description: "d" }, plan.steps[1]] }), "plan_invalid", "/steps/0/title");
  expect(() => lp({ steps: [{ id: "plan#1", title: "t", description: " " }, plan.steps[1]] }), "plan_invalid", "/steps/0/description");
  expect(() => lp({ ac_map: [{ ...plan.ac_map[0], verification: "" }, plan.ac_map[1]] }), "plan_invalid", "/ac_map/0/verification");
  const many = Array.from({ length: 101 }, (_, i) => `plan#${i + 1}`);
  expect(() => lp({ steps: steps(many) }), "plan_invalid", "/steps");
  lp({ steps: steps(many.slice(0, 100)), ac_map: [{ ac_index: 1, verification: "v", step_ids: ["plan#100"] }, plan.ac_map[1]] });
});

// 5. secret_ref --------------------------------------------------------------------------------
test("secret_ref is env: plus a variable name, and never echoes a token", () => {
  const withRef = (v: string) => projectYaml.replace("secret_ref: env:GH_TOKEN_KILN", `secret_ref: ${v}`);
  loadProject(withRef("env:GH_TOKEN_KILN"));
  for (const bad of ["file:/etc/passwd", "GH_TOKEN_KILN", "env:", "env:a b", "env:../x", "vault:path"]) {
    expect(() => loadProject(withRef(`"${bad}"`)), "schema_invalid", "/tracker/secret_ref");
  }
  const secrets = ["ghp_" + "a".repeat(36), "github_pat_" + "b".repeat(40), "sk_live_" + "c".repeat(20), "xoxb" + "d".repeat(20)];
  for (const s of secrets) {
    const err = expect(() => loadProject(withRef(`env:${s}`)), "secret_ref_invalid", "/tracker/secret_ref");
    assert.ok(!JSON.stringify(err.issues).includes(s) && !err.message.includes(s), "secret echoed");
  }
  for (const s of ["sk-" + "e".repeat(30), "ghp_" + "f".repeat(36) + "-x"]) {
    const err = expect(() => loadProject(withRef(`"env:${s}"`)), "schema_invalid", "/tracker/secret_ref");
    assert.ok(!JSON.stringify(err.issues).includes(s) && !err.message.includes(s), "secret echoed");
  }
  loadProject(projectYaml.replace("kind: github", "kind: my-custom-tracker")); // kind stays open
});

// 6. limits ------------------------------------------------------------------------------------
test("resolveLimits fills every limit from the spec 2 example", () => {
  const full = resolveLimits(loadProject(projectYaml));
  assert.deepEqual(full, { ...DEFAULT_LIMITS, setup_infra_retries: 5, budget_defaulted: { daily_budget_usd: true, budget_time_zone: true } });
  const bare = loadProject(projectYaml.replace(/^limits:.*\n/m, ""));
  assert.deepEqual(resolveLimits(bare), { max_attempts: 3, max_runs: 20, max_infra_retries: 5, stage_timeout_min: 60, run_budget_usd: 3, task_budget_usd: 40, daily_budget_usd: 100, budget_time_zone: "UTC", max_concurrency: 3, max_merge_laps: 5, setup_infra_retries: 5, budget_defaulted: { daily_budget_usd: true, budget_time_zone: true } });
});

test("resolveLimits: setup_infra_retries follows max_infra_retries unless set", () => {
  const withLimits = (l: string) => loadProject(projectYaml.replace(/^limits:.*\n/m, `limits: { ${l} }\n`));
  assert.equal(resolveLimits(withLimits("max_infra_retries: 9")).setup_infra_retries, 9);
  assert.equal(resolveLimits(withLimits("max_infra_retries: 9, setup_infra_retries: 2")).setup_infra_retries, 2);
  assert.equal(resolveLimits(withLimits("max_attempts: 2")).max_runs, 20);
});

test("limits have maxima, and max_runs must exceed 4 + 2 * max_attempts", () => {
  const withLimits = (l: string) => () => loadProject(projectYaml.replace(/^limits:.*\n/m, `limits: { ${l} }\n`));
  expect(withLimits("max_runs: 10, max_attempts: 3"), "limits_invalid", "/limits/max_runs"); // 10 <= 4 + 6
  expect(withLimits("max_runs: 20, max_attempts: 8"), "limits_invalid", "/limits/max_runs"); // 20 <= 4 + 16
  expect(withLimits("max_attempts: 9"), "limits_invalid", "/limits/max_runs"); // default max_runs 20 <= 22
  withLimits("max_runs: 11, max_attempts: 3")();
  expect(withLimits("max_runs: 201"), "schema_invalid", "/limits/max_runs");
  expect(withLimits("max_attempts: 11, max_runs: 200"), "schema_invalid", "/limits/max_attempts");
  expect(withLimits("run_budget_usd: 100000"), "schema_invalid", "/limits/run_budget_usd");
  expect(withLimits("max_concurrency: 1000"), "schema_invalid", "/limits/max_concurrency");
  expect(withLimits("stage_timeout_min: 100000"), "schema_invalid", "/limits/stage_timeout_min");
});

test("daily budget: optional, bounded, with a visible default; the budget day needs a real IANA zone", () => {
  const withLimits = (l: string) => () => loadProject(projectYaml.replace(/^limits:.*\n/m, `limits: { ${l} }\n`));
  const defaults = resolveLimits(withLimits("max_attempts: 2")());
  assert.deepEqual([defaults.daily_budget_usd, defaults.budget_time_zone], [100, "UTC"]);
  const set = resolveLimits(withLimits("daily_budget_usd: 25.5, budget_time_zone: Asia/Ho_Chi_Minh")());
  assert.deepEqual([set.daily_budget_usd, set.budget_time_zone], [25.5, "Asia/Ho_Chi_Minh"]);
  assert.deepEqual(defaults.budget_defaulted, { daily_budget_usd: true, budget_time_zone: true });
  assert.deepEqual(set.budget_defaulted, { daily_budget_usd: false, budget_time_zone: false });
  assert.deepEqual(resolveLimits(withLimits("daily_budget_usd: 7")()).budget_defaulted, { daily_budget_usd: false, budget_time_zone: true });
  expect(withLimits("daily_budget_usd: 0"), "schema_invalid", "/limits/daily_budget_usd");
  expect(withLimits("daily_budget_usd: 100001"), "schema_invalid", "/limits/daily_budget_usd");
  expect(withLimits("budget_time_zone: \"\""), "schema_invalid", "/limits/budget_time_zone");
  for (const bad of ["Mars/Olympus", "+07:00", "UTC+7", "../x"]) expect(withLimits(`budget_time_zone: "${bad}"`), "limits_invalid", "/limits/budget_time_zone");
});

// 7. task --------------------------------------------------------------------------------------
test("task: depends_on uses the task id shape; verification.required is non-empty and unique", () => {
  loadTask(taskYaml.replace("depends_on: [wedding-invite#140]", "depends_on: [wedding-invite#140, wedding-invite#141@v2]"));
  for (const bad of ["140", "../x", "wedding invite#1", "a#1\\nb"]) {
    expect(() => loadTask(taskYaml.replace("depends_on: [wedding-invite#140]", `depends_on: ["${bad}"]`)), "schema_invalid", "/depends_on/0");
  }
  expect(() => loadTask(taskYaml.replace("required: [V1, V2, V3, V4]", "required: []")), "schema_invalid", "/verification/required");
  expect(() => loadTask(taskYaml.replace("required: [V1, V2, V3, V4]", "required: [V1, V1]")), "schema_invalid", "/verification/required");
});

// 8. parser ------------------------------------------------------------------------------------
test("the depth limit is exactly MAX_DEPTH for maps and for arrays", () => {
  assert.equal(MAX_DEPTH, 32);
  const maps = (n: number) => '{"a":'.repeat(n - 1) + "{}" + "}".repeat(n - 1);
  const arrays = (n: number) => '{"a":' + "[".repeat(n - 1) + "]".repeat(n - 1) + "}";
  const yamlArrays = (n: number) => "a: " + "[".repeat(n - 1) + "]".repeat(n - 1);
  const yamlBlock = (n: number) => Array.from({ length: n }, (_, i) => `${" ".repeat(i)}k${i}:`).join("\n") + " 1\n";
  const deep = (fn: () => unknown, ok: boolean) => (ok ? fn() : expect(fn, "yaml_too_deep"));
  for (const [n, ok] of [[MAX_DEPTH, true], [MAX_DEPTH + 1, false]] as const) {
    deep(() => parseUntrusted(maps(n), "json"), ok);
    deep(() => parseUntrusted(arrays(n), "json"), ok);
    deep(() => parseUntrusted(yamlArrays(n), "yaml"), ok);
    deep(() => parseUntrusted(yamlBlock(n), "yaml"), ok);
  }
  assert.deepEqual(parseUntrusted("a: [[1]]", "yaml"), { a: [[1]] });
});

test("agent JSON must be strict JSON", () => {
  const okHandoff = JSON.stringify(handoff);
  loadHandoff(okHandoff);
  for (const bad of [
    "{ // c\n}", "{'a': 1}", "{a: 1}", '{"a": 1,}', `${okHandoff} trailing`, `{"a": 1} # c`, '{"a": 0x10}', '{"a": .5}', '{"a": +1}', '{"a": NaN}',
    '{"a": "tab\there"}', '{"a": 1}\n---\n{"b": 2}',
  ]) {
    assert.throws(() => parseUntrusted(bad, "json"), (e) => e instanceof ContractError, bad);
  }
  expect(() => loadHandoff(`${okHandoff.slice(0, -1)}, // note\n}`), "parse_error");
  expect(() => loadHandoff(`{ "task_id": 'x' }`), "parse_error");
  expect(() => loadVerifyResult("{passed: true, tiers: []}"), "parse_error");
  // YAML input keeps its YAML syntax
  assert.deepEqual(parseUntrusted("a: 1 # c\nb: 'x'\n", "yaml"), { a: 1, b: "x" });
});

// review round 3 ------------------------------------------------------------------------------
test("secret_ref: ordinary variable names pass, real-shaped tokens are rejected", () => {
  const withRef = (v: string) => projectYaml.replace("secret_ref: env:GH_TOKEN_KILN", `secret_ref: env:${v}`);
  for (const ok of ["NPM_TOKEN", "GITHUB_PAT_KILN", "SK_API_KEY", "GLPAT_TOKEN", "GH_TOKEN_KILN", "AWS_ACCESS_KEY_ID", "npm_token", "ghp_token", "sk_live_key", "XOXB_TOKEN", "AKIA_KEY"]) {
    assert.equal(loadProject(withRef(ok)).tracker?.secret_ref, `env:${ok}`, ok);
  }
  const fakes = ["ghp_" + "A1b2".repeat(9), "gho_" + "a".repeat(40), "github_pat_" + "Ab_1".repeat(10), "sk_live_" + "c".repeat(24), "xoxb" + "d".repeat(24),
    "glpat_" + "e".repeat(20), "AKIA" + "ABCDEFGHIJKLMNOP", "npm_" + "f".repeat(36)];
  for (const f of fakes) {
    const err = expect(() => loadProject(withRef(f)), "secret_ref_invalid", "/tracker/secret_ref");
    assert.ok(!JSON.stringify(err.issues).includes(f) && !err.message.includes(f), "secret echoed");
  }
});

test("secret_ref: a GitHub App token of the format of October 2026 is refused and not echoed, whole or cut (#110)", () => {
  const withRef = (v: string) => projectYaml.replace("secret_ref: env:GH_TOKEN_KILN", `secret_ref: "env:${v}"`);
  const token = fakeAppToken();
  for (const [value, code] of [[token, "schema_invalid"], [token.slice(0, 60), "secret_ref_invalid"]] as const) {
    const cut = value.replaceAll("-", "_");
    const err = expect(() => loadProject(withRef(code === "schema_invalid" ? value : cut)), code, "/tracker/secret_ref");
    assert.ok(!JSON.stringify(err.issues).includes(value.slice(0, 30)) && !err.message.includes(value.slice(0, 30)), "secret echoed");
  }
});

test("secret_ref: 36 characters after the GitHub prefix are a token, 35 are a variable name (#110)", () => {
  const withRef = (v: string) => projectYaml.replace("secret_ref: env:GH_TOKEN_KILN", `secret_ref: env:${v}`);
  const name = `${"gh"}s_1234567_${"aB3d".repeat(10)}`.slice(0, 4 + 35);
  assert.equal(loadProject(withRef(name)).tracker?.secret_ref, `env:${name}`);
  expect(() => loadProject(withRef(`${name}Z`)), "secret_ref_invalid", "/tracker/secret_ref");
});

test("loadPlan without a task throws a ContractError, not a TypeError", () => {
  const text = JSON.stringify(plan);
  for (const opts of [undefined, {}, { task: undefined }, { task: null }] as unknown[]) {
    expect(() => loadPlan(text, opts as { task: Task }), "plan_invalid", "/task");
  }
});

test("handoff: CR-only line endings and ANSI colour codes are normalized", () => {
  assert.equal(load({ summary: "a\rb\r\nc\n" }).summary, "a\nb\nc\n");
  assert.equal(load({ summary: "\u001b[1;31mred\u001b[0m" }).summary, "red");
});
