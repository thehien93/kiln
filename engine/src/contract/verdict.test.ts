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

const load = (v: unknown, extra: { expectedHeadSha?: string; task?: Task } = {}) => loadVerdict(JSON.stringify(v), { task: TASK, expectedHeadSha: SHA, ...extra });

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

test("reject needs a failing item (a reject with every criterion passing is refused)", () => {
  const r = reject();
  r.criteria.functional = "pass";
  r.acceptance_criteria[0]!.status = "pass";
  code(() => load(r), "verdict_inconsistent", "/decision");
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
  code(() => load({ ...accept(), head_sha: "c".repeat(40) }), "verdict_inconsistent", "/head_sha");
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
  code(() => loadVerdict("x".repeat(128 * 1024 + 1), { task: TASK, expectedHeadSha: SHA }), "too_large");
  const many = reject();
  many.findings = Array.from({ length: 51 }, () => reject().findings[0]!);
  code(() => load(many), "schema_invalid", "/findings");
  const long = reject();
  long.findings[0]!.repro = "r".repeat(4001);
  code(() => load(long), "schema_invalid", "/findings/0/repro");
  const ctl = reject();
  ctl.findings[0]!.description = "bad \u001b[31m escape";
  code(() => load(ctl), "schema_invalid", "/findings/0/description");
});

test("untrusted input: not JSON, duplicate keys, wrong types and a missing task are typed errors", () => {
  code(() => loadVerdict("accept", { task: TASK, expectedHeadSha: SHA }), "not_json");
  code(() => loadVerdict('{"decision":"accept","decision":"reject"}', { task: TASK, expectedHeadSha: SHA }), "duplicate_key");
  code(() => loadVerdict("{}", { task: TASK, expectedHeadSha: SHA }), "schema_invalid");
  code(() => loadVerdict(Uint8Array.from([0x7b, 0xff, 0x7d]), { task: TASK, expectedHeadSha: SHA }), "invalid_encoding");
  code(() => loadVerdict(JSON.stringify(accept()), {} as never), "verdict_inconsistent", "/task");
  // the graded SHA is required: a loader call without it is a caller bug, never "any SHA is fine"
  code(() => loadVerdict(JSON.stringify(accept()), { task: TASK } as never), "verdict_inconsistent", "/task");
});

test("accept is refused while any critical or major finding is open, with every criterion and AC passing", () => {
  for (const criterion of ["functional", "scope", "tests", "code_quality", "relaxation"] as const) {
    for (const severity of ["critical", "major"] as const) {
      const v = accept();
      v.findings = [{ criterion, severity, file: "a.ts", line: 1, description: "d", repro: "r" }];
      code(() => load(v), "verdict_inconsistent", "/decision");
    }
  }
});

test("a relaxation finding forces a reject, whatever its severity", () => {
  for (const severity of ["critical", "major", "minor"] as const) {
    const v = accept();
    v.findings = [{ criterion: "relaxation", severity, file: "e2e/x.spec.ts", line: null, description: "test deleted", repro: "git diff shows the file removed" }];
    const e = code(() => load(v), "verdict_inconsistent", "/decision");
    assert.ok(e.issues.some((i) => i.path === "/decision" && /relaxation/.test(i.message)), severity);
  }
  // the same finding in a reject that marks tests as failed loads
  const r = accept();
  r.decision = "reject";
  r.criteria.tests = "fail";
  r.findings = [{ criterion: "relaxation", severity: "critical", file: "e2e/x.spec.ts", line: null, description: "test deleted", repro: "see diff" }];
  assert.equal(load(r).decision, "reject");
});

test("each limit has its own test: task_id, head_sha, model, evidence, description, repro, file, AC entries", () => {
  const longId = `demo#${"k".repeat(200)}`;
  const longTask: Task = { ...TASK, task_id: longId };
  code(() => load({ ...accept(), task_id: longId }, { task: longTask }), "schema_invalid", "/task_id");
  code(() => load({ ...accept(), head_sha: "b".repeat(65) }, { expectedHeadSha: "b".repeat(65) }), "schema_invalid", "/head_sha");
  code(() => load({ ...accept(), agent: { runtime: "claude", model: "m".repeat(201) } }), "schema_invalid", "/agent/model");
  const ev = accept();
  ev.acceptance_criteria[0]!.evidence = "e".repeat(2001);
  code(() => load(ev), "schema_invalid", "/acceptance_criteria/0/evidence");
  const d = reject();
  d.findings[0]!.description = "d".repeat(2001);
  code(() => load(d), "schema_invalid", "/findings/0/description");
  const f = reject();
  f.findings[0]!.file = "f".repeat(501);
  code(() => load(f), "schema_invalid", "/findings/0/file");
  const many = accept();
  many.acceptance_criteria = Array.from({ length: 101 }, (_, i) => ({ ac_index: i + 1, status: "pass" as const, evidence: "e" }));
  code(() => load(many), "schema_invalid", "/acceptance_criteria");
  // exactly at the limits is fine
  const edge = reject();
  edge.findings[0]!.description = "d".repeat(2000);
  edge.findings[0]!.repro = "r".repeat(4000);
  edge.findings[0]!.file = `${"f".repeat(496)}.ts`;
  edge.acceptance_criteria[1]!.evidence = "e".repeat(2000);
  assert.equal(load(edge).decision, "reject");
});

test("control characters are refused in every free text field", () => {
  const evid = accept();
  evid.acceptance_criteria[0]!.evidence = "a\u0007b";
  code(() => load(evid), "schema_invalid", "/acceptance_criteria/0/evidence");
  const rep = reject();
  rep.findings[0]!.repro = "a\u0000b";
  code(() => load(rep), "schema_invalid", "/findings/0/repro");
  const mod = accept();
  mod.agent.model = "m\nodel";
  code(() => load(mod), "schema_invalid", "/agent/model");
  const nl = reject();
  nl.findings[0]!.file = "a\nb.ts";
  code(() => load(nl), "schema_invalid", "/findings/0/file");
  const ok = reject();
  ok.findings[0]!.repro = "step 1\n\tstep 2";
  assert.equal(load(ok).decision, "reject");
});

test("the limit constants are the documented values, and the edge sizes load", () => {
  assert.equal(MAX_VERDICT_BYTES, 128 * 1024);
  assert.equal(MAX_FINDINGS, 50);
  const fifty = reject();
  fifty.findings = Array.from({ length: 50 }, () => reject().findings[0]!);
  assert.equal(load(fifty).findings.length, 50);
  const text = JSON.stringify(accept());
  assert.equal(loadVerdict(text + " ".repeat(128 * 1024 - text.length), { task: TASK, expectedHeadSha: SHA }).decision, "accept");
  code(() => loadVerdict(text + " ".repeat(128 * 1024 - text.length + 1), { task: TASK, expectedHeadSha: SHA }), "too_large");
});

test("identity and shape rules each have their own test", () => {
  // task id must look like <project>#<key>, even when verdict and task agree
  const badTask: Task = { ...TASK, task_id: "BAD ID" };
  code(() => load({ ...accept(), task_id: "BAD ID" }, { task: badTask }), "verdict_inconsistent", "/task_id");
  // head sha must be a full lowercase hex SHA, even when it equals the expected value
  code(() => load({ ...accept(), head_sha: "HEAD" }, { expectedHeadSha: "HEAD" }), "verdict_inconsistent", "/head_sha");
  code(() => load({ ...accept(), head_sha: "b".repeat(39) }, { expectedHeadSha: "b".repeat(39) }), "verdict_inconsistent", "/head_sha");
  code(() => load({ ...accept(), agent: { runtime: "claude", model: "  " } }), "verdict_inconsistent", "/agent/model");
});

test("functional fail needs a reason: a failed AC or a functional finding", () => {
  const v = reject();
  v.acceptance_criteria[0]!.status = "pass";
  v.criteria.tests = "fail";
  v.findings = [{ criterion: "tests", severity: "major", file: "a.ts", line: 1, description: "d", repro: "r" }];
  code(() => load(v), "verdict_inconsistent", "/criteria/functional");
  v.findings.push({ criterion: "functional", severity: "major", file: "a.ts", line: 2, description: "d", repro: "r" });
  assert.equal(load(v).decision, "reject");
});

test("ac_index below 1, blank evidence, blank description and a line over 10000000 are refused", () => {
  const zero = accept();
  zero.acceptance_criteria[0]!.ac_index = 0;
  code(() => load(zero), "verdict_inconsistent", "/acceptance_criteria/0/ac_index");
  const blank = accept();
  blank.acceptance_criteria[0]!.evidence = "  ";
  code(() => load(blank), "verdict_inconsistent", "/acceptance_criteria/0/evidence");
  const desc = reject();
  desc.findings[0]!.description = " ";
  code(() => load(desc), "verdict_inconsistent", "/findings/0/description");
  const line = reject();
  line.findings[0]!.line = 10_000_001;
  code(() => load(line), "verdict_inconsistent", "/findings/0/line");
});

const minorFinding = (criterion: "functional" | "scope" | "tests" | "code_quality" = "code_quality") => ({ criterion, severity: "minor" as const, file: "a.ts", line: 3, description: "naming", repro: "" });

test("spec 6.3: failing any criterion is a reject, whatever the severity of the findings", () => {
  // a failed AC and no findings: valid, the AC evidence says what to fix
  const acOnly = reject();
  acOnly.findings = [];
  assert.equal(load(acOnly).decision, "reject");
  // code_quality failed with one minor finding: valid
  const cq = accept();
  cq.decision = "reject";
  cq.criteria.code_quality = "fail";
  cq.findings = [minorFinding()];
  assert.equal(load(cq).decision, "reject");
  // each criterion alone, with a minor finding under it
  for (const k of ["scope", "tests", "code_quality"] as const) {
    const v = accept();
    v.decision = "reject";
    v.criteria[k] = "fail";
    v.findings = [minorFinding(k)];
    assert.equal(load(v).decision, "reject", k);
  }
  // a failed criterion but no failed AC and no finding: nothing for the implementer to act on
  const bare = accept();
  bare.decision = "reject";
  bare.criteria.scope = "fail";
  code(() => load(bare), "verdict_inconsistent", "/findings");
  // minor findings alone with everything passing never reject
  const minorOnly = accept();
  minorOnly.decision = "reject";
  minorOnly.findings = [minorFinding()];
  code(() => load(minorOnly), "verdict_inconsistent", "/decision");
  // and an accept with each of these is refused
  for (const v of [{ ...acOnly, decision: "accept" }, { ...cq, decision: "accept" }, { ...bare, decision: "accept" }, { ...minorOnly, decision: "accept", criteria: { ...minorOnly.criteria, code_quality: "fail" } }]) {
    code(() => load(v), "verdict_inconsistent", "/decision");
  }
  // an accept with only minor findings and everything passing is fine
  const okMinor = accept();
  okMinor.findings = [minorFinding()];
  assert.equal(load(okMinor).decision, "accept");
});

test("the four graded examples of the evaluate skill load as verdicts", () => {
  const base = accept();
  const acs = (a: "pass" | "fail", b: "pass" | "fail") => [{ ac_index: 1, status: a, evidence: "seen in the app" }, { ac_index: 2, status: b, evidence: "seen in the app" }];
  const f = (criterion: "functional" | "scope" | "tests" | "code_quality" | "relaxation", severity: "critical" | "major" | "minor", file: string | null, line: number | null) =>
    ({ criterion, severity, file, line, description: "d", repro: severity === "minor" ? "" : "r" });
  const ex1: Verdict = { ...base, decision: "reject", criteria: { functional: "fail", scope: "pass", tests: "fail", code_quality: "pass" }, acceptance_criteria: acs("fail", "pass"), findings: [f("functional", "critical", "src/rsvp.ts", 41)] };
  const ex2: Verdict = { ...base, decision: "reject", criteria: { functional: "pass", scope: "fail", tests: "fail", code_quality: "pass" }, acceptance_criteria: acs("pass", "pass"),
    findings: [f("relaxation", "critical", "e2e/export.spec.ts", null), f("relaxation", "critical", ".kiln/lessons/export.md", 1)] };
  const ex3: Verdict = { ...base, acceptance_criteria: acs("pass", "pass"), findings: [f("code_quality", "minor", "src/rsvp.ts", 12)] };
  const ex4: Verdict = { ...base, decision: "reject", criteria: { functional: "pass", scope: "fail", tests: "fail", code_quality: "pass" }, acceptance_criteria: acs("pass", "pass"),
    findings: [f("scope", "major", "src/guest.ts", 1), f("tests", "major", "src/delete-button.tsx", 8)] };
  for (const [name, v] of [["example 1", ex1], ["example 2", ex2], ["example 3", ex3], ["example 4", ex4]] as const) assert.doesNotThrow(() => load(v), name);
  assert.equal(load(ex3).decision, "accept");
});

test("a relaxation finding with the failed criteria marked loads as a reject at every severity", () => {
  for (const severity of ["critical", "major", "minor"] as const) {
    const v = accept();
    v.decision = "reject";
    v.criteria.tests = "fail";
    v.findings = [{ criterion: "relaxation", severity, file: "e2e/x.spec.ts", line: null, description: "test deleted", repro: severity === "minor" ? "" : "see diff" }];
    assert.equal(load(v).decision, "reject", severity);
  }
});
