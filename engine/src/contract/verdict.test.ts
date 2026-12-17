import assert from "node:assert/strict";
import { test } from "node:test";
import { ContractError, MAX_FINDINGS, MAX_VERDICT_BYTES, loadVerdict, readSchema } from "./index.ts";
import type { Task, Verdict } from "./index.ts";

const SHA = "b".repeat(40);
const TASK: Task = {
  task_id: "demo#1", type: "bugfix", title: "Fix RSVP encoding", objective: "Emoji names survive.",
  acceptance_criteria: ["Emoji names are stored intact", "Long names are accepted"], constraints: [],
  verification: { required: ["V1"] }, readiness: "ready",
};

const accept = (): Verdict => ({
  task_id: "demo#1", head_sha: SHA, agent: { runtime: "claude", model: "m-eval" }, decision: "accept",
  criteria: { functional: "pass", scope: "pass", tests: "pass", code_quality: "pass" },
  acceptance_criteria: [
    { ac_index: 1, status: "pass", evidence: "Submitted an emoji name in the form; the list shows it intact." },
    { ac_index: 2, status: "pass", evidence: "A 255 character name was accepted and shown." },
  ],
  findings: [],
});

const reject = (): Verdict => ({
  ...accept(), decision: "reject",
  criteria: { functional: "fail", scope: "pass", tests: "pass", code_quality: "pass" },
  acceptance_criteria: [
    { ac_index: 1, status: "fail", evidence: "The saved name shows ?? instead of the emoji." },
    { ac_index: 2, status: "pass", evidence: "A 255 character name was accepted." },
  ],
  findings: [{ criterion: "functional", severity: "major", file: "src/db.ts", line: 12, description: "Charset is still utf8.", repro: "Submit the name 'Ann 😀' and reload the list." }],
});

const load = (v: unknown, extra: { expectedHeadSha?: string } = {}) => loadVerdict(JSON.stringify(v), { task: TASK, ...extra });

function code(fn: () => unknown, expected: ContractError["code"], path?: string): ContractError {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof ContractError, String(e));
    assert.equal(e.code, expected, e.message);
    if (path !== undefined) assert.ok(e.issues.some((i) => i.path.includes(path)), JSON.stringify(e.issues));
    return e;
  }
  return assert.fail("expected a ContractError");
}

test("a valid accept and a valid reject load", () => {
  assert.equal(load(accept()).decision, "accept");
  assert.equal(load(reject()).findings[0]?.line, 12);
});

// Criterion: a verdict has no overall score
test("a verdict has no overall score: the schema rejects one", () => {
  for (const field of ["score", "overall_score", "rating", "confidence"]) {
    code(() => load({ ...accept(), [field]: 8 }), "schema_invalid", `/${field}`);
  }
  code(() => load({ ...accept(), criteria: { ...accept().criteria, score: 3 } }), "schema_invalid", "/criteria/score");
  code(() => load({ ...reject(), findings: [{ ...reject().findings[0], score: 2 }] }), "schema_invalid", "/findings/0/score");
});

test("a score under any name, at any depth, is rejected; a legitimate line number is not", () => {
  const names = ["grade", "points", "total", "overall", "quality_score", "Score", "SCORE", "rating", "stars", "confidence", "scores"];
  for (const n of names) {
    code(() => load({ ...accept(), [n]: 3 }), "schema_invalid", `/${n}`);
    code(() => load({ ...accept(), criteria: { ...accept().criteria, [n]: 3 } }), "schema_invalid", `/criteria/${n}`);
    code(() => load({ ...accept(), acceptance_criteria: [{ ...accept().acceptance_criteria[0], [n]: 9 }, accept().acceptance_criteria[1]] }), "schema_invalid", `/acceptance_criteria/0/${n}`);
    code(() => load({ ...reject(), findings: [{ ...reject().findings[0], [n]: 1 }] }), "schema_invalid", `/findings/0/${n}`);
    code(() => load({ ...accept(), agent: { ...accept().agent, [n]: 1 } }), "schema_invalid", `/agent/${n}`);
  }
  // a score as a string, an array or an object is just as unknown
  code(() => load({ ...accept(), meta: { score: 1 } }), "schema_invalid", "/meta");
  // legitimate numbers: line and ac_index load, also at the edges
  const edge = reject();
  edge.findings[0]!.line = 10_000_000;
  assert.equal(load(edge).findings[0]?.line, 10_000_000);
  assert.equal(load(reject()).acceptance_criteria[0]?.ac_index, 1);
});

test("structurally, every object in the schema forbids unknown keys", () => {
  const open: string[] = [];
  const walk = (n: unknown, at: string): void => {
    if (typeof n !== "object" || n === null) return;
    const o = n as Record<string, unknown>;
    if (o["type"] === "object" && o["additionalProperties"] !== false) open.push(at);
    for (const [k, v] of Object.entries(o)) walk(v, `${at}/${k}`);
  };
  walk(readSchema("verdict"), "");
  assert.deepEqual(open, []);
});

test("the schema declares no numeric type except line and ac_index", () => {
  const numeric: string[] = [];
  const walk = (n: unknown, at: string): void => {
    if (typeof n !== "object" || n === null) return;
    const o = n as Record<string, unknown>;
    const t = o["type"];
    const has = (name: string): boolean => t === name || (Array.isArray(t) && t.includes(name));
    if (has("number") || has("integer")) numeric.push(at);
    for (const [k, v] of Object.entries(o)) walk(v, `${at}/${k}`);
  };
  walk(readSchema("verdict"), "");
  assert.deepEqual(numeric.sort(), ["/properties/acceptance_criteria/items/properties/ac_index", "/properties/findings/items/properties/line"]);
});

test("every required part is required: no criterion, finding field or decision may be left out", () => {
  const s = readSchema("verdict") as { required: string[] };
  for (const k of ["decision", "criteria", "acceptance_criteria", "findings"]) assert.ok(s.required.includes(k), k);
  const v: Record<string, unknown> = { ...accept() };
  delete v["criteria"];
  code(() => load(v), "schema_invalid", "/criteria");
  code(() => load({ ...accept(), criteria: { functional: "pass", scope: "pass", tests: "pass" } }), "schema_invalid", "/criteria/code_quality");
  code(() => load({ ...reject(), findings: [{ criterion: "functional", severity: "major", file: "a.ts", line: 1, description: "x" }] }), "schema_invalid", "/findings/0/repro");
  code(() => load({ ...accept(), decision: "maybe" }), "schema_invalid", "/decision");
  code(() => load({ ...accept(), criteria: { ...accept().criteria, tests: "partial" } }), "schema_invalid", "/criteria/tests");
});

test("accept while any criterion fails is invalid, and so is accept with an open major finding", () => {
  for (const k of ["functional", "scope", "tests", "code_quality"] as const) {
    const v = accept();
    v.criteria[k] = "fail";
    if (k === "functional") v.acceptance_criteria[0]!.status = "fail";
    code(() => load(v), "verdict_inconsistent", "/decision");
  }
  const a = accept();
  a.acceptance_criteria[1]!.status = "fail";
  code(() => load(a), "verdict_inconsistent", "/decision");
  const f = accept();
  f.findings = [{ criterion: "code_quality", severity: "major", file: "a.ts", line: 3, description: "d", repro: "r" }];
  code(() => load(f), "verdict_inconsistent");
});

test("reject needs a failing item and a finding", () => {
  const r = reject();
  r.criteria.functional = "pass";
  r.acceptance_criteria[0]!.status = "pass";
  code(() => load(r), "verdict_inconsistent", "/decision");
  const noFinding = reject();
  noFinding.findings = [];
  code(() => load(noFinding), "verdict_inconsistent", "/findings");
});

test("functional must agree with the acceptance criteria", () => {
  const v = reject();
  v.criteria.functional = "pass";
  code(() => load(v), "verdict_inconsistent", "/criteria/functional");
});

test("every acceptance criterion of the task is answered exactly once", () => {
  const missing = accept();
  missing.acceptance_criteria.pop();
  code(() => load(missing), "verdict_inconsistent", "/acceptance_criteria");
  const dup = accept();
  dup.acceptance_criteria[1]!.ac_index = 1;
  code(() => load(dup), "verdict_inconsistent", "ac_index");
  const extra = accept();
  extra.acceptance_criteria.push({ ac_index: 3, status: "pass", evidence: "e" });
  code(() => load(extra), "verdict_inconsistent", "/acceptance_criteria/2/ac_index");
});

test("the verdict must be for this task and this commit", () => {
  code(() => load({ ...accept(), task_id: "demo#2" }), "verdict_inconsistent", "/task_id");
  code(() => load({ ...accept(), head_sha: "c".repeat(40) }, { expectedHeadSha: SHA }), "verdict_inconsistent", "/head_sha");
  code(() => load({ ...accept(), head_sha: "HEAD" }), "verdict_inconsistent", "/head_sha");
});

test("finding paths and lines are checked", () => {
  for (const file of ["/etc/passwd", "../x.ts", "a\u0000b.ts", "a\\b.ts"]) {
    const v = reject();
    v.findings[0]!.file = file;
    code(() => load(v), file.includes("\u0000") ? "schema_invalid" : "verdict_inconsistent", "/findings/0/file");
  }
  const noLine = reject();
  noLine.findings[0]!.line = 0;
  code(() => load(noLine), "verdict_inconsistent", "/findings/0/line");
  const orphan = reject();
  orphan.findings[0]!.file = null;
  code(() => load(orphan), "verdict_inconsistent", "/findings/0/line");
  const behavior = reject();
  behavior.findings[0]!.file = null;
  behavior.findings[0]!.line = null;
  assert.equal(load(behavior).findings[0]?.file, null);
});

test("a major finding needs a repro, and cannot sit under a criterion marked pass", () => {
  const v = reject();
  v.findings[0]!.repro = " ";
  code(() => load(v), "verdict_inconsistent", "/findings/0/repro");
  const w = reject();
  w.findings.push({ criterion: "scope", severity: "major", file: "a.ts", line: 1, description: "d", repro: "r" });
  code(() => load(w), "verdict_inconsistent", "/findings/1/criterion");
});

test("size limits: bytes, finding count, field length, control characters", () => {
  code(() => loadVerdict("x".repeat(MAX_VERDICT_BYTES + 1), { task: TASK }), "too_large");
  const many = reject();
  many.findings = Array.from({ length: MAX_FINDINGS + 1 }, () => reject().findings[0]!);
  code(() => load(many), "schema_invalid", "/findings");
  const long = reject();
  long.findings[0]!.repro = "r".repeat(4001);
  code(() => load(long), "schema_invalid", "/findings/0/repro");
  const ctl = reject();
  ctl.findings[0]!.description = "bad \u001b[31m escape";
  code(() => load(ctl), "schema_invalid", "/findings/0/description");
});

test("untrusted input: not JSON, duplicate keys, wrong types and a missing task are typed errors", () => {
  code(() => loadVerdict("accept", { task: TASK }), "not_json");
  code(() => loadVerdict('{"decision":"accept","decision":"reject"}', { task: TASK }), "duplicate_key");
  code(() => loadVerdict("{}", { task: TASK }), "schema_invalid");
  code(() => loadVerdict(Uint8Array.from([0x7b, 0xff, 0x7d]), { task: TASK }), "invalid_encoding");
  code(() => loadVerdict(JSON.stringify(accept()), {} as never), "verdict_inconsistent", "/task");
});
