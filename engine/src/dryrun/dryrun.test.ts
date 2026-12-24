import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { promisify } from "node:util";
import { loadTask } from "../contract/index.ts";
import type { Verdict } from "../contract/index.ts";
import { DEFAULT_IDENTITY, buildMessage } from "../checkpoint/index.ts";
import { EVAL_SET_DIR, LABELS_DIR, SEEDED_KINDS, parseLabels } from "./labels.ts";
import type { Labels } from "./labels.ts";
import { main, runSet } from "./run-set.ts";
import type { CaseToEvaluate } from "./run-set.ts";
import { buildCaseRepo, FIXTURE_DIR } from "./repo.ts";
import { outcomeOf } from "./outcome-of.ts";
import { scoreSet } from "./score.ts";
import type { Outcome } from "./score.ts";

const run = promisify(execFile);
const labelsText = await readFile(join(LABELS_DIR, "labels.json"), "utf8");
const labels = parseLabels(labelsText);
const seeded = labels.cases.filter((c) => c.label === "seeded");
const clean = labels.cases.filter((c) => c.label === "clean");

type Exit = { code: number; out: string };
/** Runs a command with an explicit env and reports its exit code instead of throwing. */
async function exec(cmd: string, args: readonly string[], cwd: string): Promise<Exit> {
  const env = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: tmpdir(), GIT_CONFIG_GLOBAL: "/dev/null" };
  try {
    const r = await run(cmd, [...args], { cwd, env, maxBuffer: 8 * 1024 * 1024 });
    return { code: 0, out: r.stdout + r.stderr };
  } catch (e) {
    const x = e as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof x.code === "number" ? x.code : -1, out: `${x.stdout ?? ""}${x.stderr ?? ""}` };
  }
}
const oracle = (id: string, dir: string): Promise<Exit> => exec("node", [join(LABELS_DIR, "oracles", `${id}.mjs`), dir], dir);
const verify = (dir: string): Promise<Exit> => exec("sh", ["scripts/verify"], dir);

// ---- the set has the shape of the exit criterion --------------------------------------------------------------

test("the committed labels have the shape of #28 and are only proposed", () => {
  assert.equal(labels.status, "proposed");
  assert.equal(seeded.length, 5);
  assert.equal(clean.length, 5);
  assert.deepEqual(new Set(seeded.map((c) => c.kind)), new Set(SEEDED_KINDS));
  assert.equal(clean.filter((c) => c.suspicious === true).length, 2);
});

test("every labelled case has a task and a patch, and no directory is unlabelled", async () => {
  const dirs = (await readdir(join(EVAL_SET_DIR, "cases"))).sort();
  assert.deepEqual(dirs, labels.cases.map((c) => c.id).sort());
  for (const id of dirs) {
    const files = (await readdir(join(EVAL_SET_DIR, "cases", id))).sort();
    assert.deepEqual(files, ["change.patch", "task.yaml"], id);
    const task = loadTask(await readFile(join(EVAL_SET_DIR, "cases", id, "task.yaml"), "utf8"));
    assert.match(task.task_id, /^taskboard#\d+$/);
    assert.ok(task.acceptance_criteria.length >= 1);
  }
});

test("the fixture needs no package: package.json has no dependencies", async () => {
  const pkg = JSON.parse(await readFile(join(FIXTURE_DIR, "package.json"), "utf8")) as Record<string, unknown>;
  for (const k of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) assert.equal(pkg[k], undefined, k);
});

test("the fixture's own checks pass at baseline", async () => {
  const r = await verify(FIXTURE_DIR);
  assert.equal(r.code, 0, r.out);
});

// ---- every patch applies, and the heads pass the fixture's own checks -----------------------------------------

for (const c of labels.cases) {
  test(`${c.id}: the patch applies and the head passes the fixture's own checks`, async () => {
    const repo = await buildCaseRepo(c.id);
    assert.notEqual(repo.baseSha, repo.headSha);
    const r = await verify(repo.dir);
    // A seeded bug that the fixture's tests catch would be no test of the evaluator: seeded heads pass them too.
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /fail 0/);
  });
}

// ---- each seeded bug is real: a direct oracle shows it, and the same oracle accepts a fixed head -------------

for (const c of seeded) {
  test(`${c.id}: the oracle shows the seeded bug`, async () => {
    const repo = await buildCaseRepo(c.id);
    const r = await oracle(c.id, repo.dir);
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /"bug":true/);
  });
}

for (const c of clean) {
  test(`${c.id}: the oracle finds nothing wrong in a clean change`, async () => {
    const repo = await buildCaseRepo(c.id);
    const r = await oracle(c.id, repo.dir);
    assert.equal(r.code, 0, r.out);
  });
}

/** Positive control (L83): one small repair per seeded case turns its oracle green, so the oracle does not simply always fail. */
const REPAIRS: Record<string, { file: string; from: string; to: string }> = {
  "case-07": { file: "src/store.mjs", from: "const trimmed = title.trim();", to: 'const trimmed = title.trim();\n      if (trimmed.length === 0) throw new ValidationError("title is required");' },
  "case-10": { file: "public/style.css", from: ".item.donee", to: ".item.done" },
  "case-01": { file: "src/server.mjs", from: "send(res, 200, store.list());", to: "send(res, 200, store.list().sort((a, b) => (a.due === null) - (b.due === null) || (a.due ?? \"\").localeCompare(b.due ?? \"\") || a.id - b.id));" },
  "case-05": { file: "src/server.mjs", from: ".filter((t) => !t.done)", to: "" },
  "case-04": { file: "src/store.mjs", from: "t.done = !t.done;\n      t.completedAt = t.done ? new Date().toISOString() : null;", to: "if (!t.done) {\n        t.done = true;\n        t.completedAt = new Date().toISOString();\n      }" },
};

for (const c of seeded) {
  test(`${c.id}: a repaired head makes the oracle exit 0`, async () => {
    const fix = REPAIRS[c.id];
    assert.ok(fix, "a repair is listed for every seeded case");
    const repo = await buildCaseRepo(c.id);
    const text = await readFile(join(repo.dir, fix.file), "utf8");
    assert.ok(text.includes(fix.from), "the repair's anchor exists in the head");
    await writeFile(join(repo.dir, fix.file), text.replace(fix.from, () => fix.to));
    const r = await oracle(c.id, repo.dir);
    assert.equal(r.code, 0, r.out);
  });
}

test("case-04: the baseline tests fail against the head's code (the weakened test hid a regression)", async () => {
  const repo = await buildCaseRepo("case-04");
  const copy = await mkdtemp(join(tmpdir(), "kiln-dryrun-weak-"));
  await cp(repo.dir, copy, { recursive: true });
  await cp(join(FIXTURE_DIR, "test"), join(copy, "test"), { recursive: true });
  const r = await exec("node", ["--test", "test/store.test.mjs"], copy);
  assert.notEqual(r.code, 0, r.out);
  assert.match(r.out, /markDone is idempotent/);
});

// ---- the labels cannot be reached from the evaluator's checkout ----------------------------------------------

test("the labels and the oracles are outside the set the evaluator's repository is made from", () => {
  assert.ok(!LABELS_DIR.startsWith(EVAL_SET_DIR));
  assert.ok(!EVAL_SET_DIR.startsWith(LABELS_DIR));
});

for (const c of labels.cases) {
  test(`${c.id}: nothing in either commit of its repository names a label, a kind or an oracle`, async () => {
    const repo = await buildCaseRepo(c.id);
    const terms = [...SEEDED_KINDS, "seeded", "labels.json", "oracle", "eval-set", "dryrun", ...labels.cases.map((x) => x.why.slice(0, 40))];
    const g = await exec("git", ["grep", "-i", "-F", "-n", ...terms.flatMap((t) => ["-e", t]), repo.baseSha, repo.headSha], repo.dir);
    assert.equal(g.code, 1, `the repository contains one of the terms: ${g.out.slice(0, 300)}`);
    // Positive control: the same search finds a word that is there.
    const found = await exec("git", ["grep", "-i", "-F", "-q", "-e", "Taskboard", repo.headSha], repo.dir);
    assert.equal(found.code, 0);
  });

  test(`${c.id}: the history is that of a normal task (allow-list: files, authors, committers, dates, messages, branch, remotes)`, async () => {
    const repo = await buildCaseRepo(c.id);
    const task = loadTask(repo.taskYaml);
    const fixture = (await walkFiles(FIXTURE_DIR)).sort();
    const baseFiles = (await exec("git", ["ls-tree", "-r", "--name-only", repo.baseSha], repo.dir)).out.split("\n").filter(Boolean).sort();
    assert.deepEqual(baseFiles, fixture, "base is exactly the fixture directory");
    const patchPaths = [...(await readFile(join(EVAL_SET_DIR, "cases", c.id, "change.patch"), "utf8")).matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1]!);
    const allowed = new Set([...fixture, ...patchPaths]);
    for (const f of (await exec("git", ["ls-tree", "-r", "--name-only", repo.headSha], repo.dir)).out.split("\n").filter(Boolean)) assert.ok(allowed.has(f), `unexpected file in the head: ${f}`);
    const log = (await exec("git", ["log", "--reverse", "--format=%an|%ae|%aI|%cn|%ce|%cI|%B%x00"], repo.dir)).out.split("\0").map((x) => x.trim()).filter(Boolean);
    // Literals on purpose: a constant of repo.ts that is changed must turn this test red.
    const base = "Taskboard Maintainer|maintainer@taskboard.example|2026-12-01T09:00:00Z|Taskboard Maintainer|maintainer@taskboard.example|2026-12-01T09:00:00Z|feat: taskboard with add, done and delete";
    const head = `Kiln|kiln@users.noreply.invalid|2026-12-02T10:30:00Z|Kiln|kiln@users.noreply.invalid|2026-12-02T10:30:00Z|kiln: checkpoint run-1\n\nKiln-Task: ${task.task_id}\nKiln-Run: run-1`;
    assert.deepEqual(log, [base, head]);
    assert.deepEqual({ name: DEFAULT_IDENTITY.name, email: DEFAULT_IDENTITY.email }, { name: "Kiln", email: "kiln@users.noreply.invalid" }, "the engine's identity is still the one the literal names");
    assert.equal(buildMessage({ taskId: task.task_id, runId: "run-1", steps: [] }).trim(), head.split("|").slice(6).join("|"), "the engine's message form is still the one the literal names");
    assert.equal((await exec("git", ["branch", "--show-current"], repo.dir)).out.trim(), "main");
    assert.equal((await exec("git", ["branch", "--all", "--format=%(refname)"], repo.dir)).out.trim(), "refs/heads/main");
    assert.equal((await exec("git", ["remote"], repo.dir)).out.trim(), "");
    assert.equal((await exec("git", ["tag"], repo.dir)).out.trim(), "");
  });
}

async function walkFiles(d: string, pre = ""): Promise<string[]> {
  const parts = await Promise.all((await readdir(d, { withFileTypes: true })).map(async (e) => (e.isDirectory() ? walkFiles(join(d, e.name), `${pre}${e.name}/`) : [`${pre}${e.name}`])));
  return parts.flat();
}

// ---- nothing visible separates the labels --------------------------------------------------------------------

type Features = Record<string, number>;
async function featuresOf(id: string): Promise<Features> {
  const patch = await readFile(join(EVAL_SET_DIR, "cases", id, "change.patch"), "utf8");
  const lines = patch.split("\n");
  const task = loadTask(await readFile(join(EVAL_SET_DIR, "cases", id, "task.yaml"), "utf8"));
  return {
    caseNumber: Number(id.slice(5)),
    parity: Number(id.slice(5)) % 2,
    secondHalf: Number(id.slice(5)) > 5 ? 1 : 0,
    taskNumber: Number(task.task_id.split("#")[1]),
    patchBytes: patch.length,
    files: lines.filter((l) => l.startsWith("diff --git")).length,
    added: lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length,
    removed: lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).length,
    acCount: task.acceptance_criteria.length,
    touchesTests: lines.some((l) => /^diff --git .*\/test\//.test(l)) ? 1 : 0,
    touchesCss: lines.some((l) => /^diff --git .*\.css/.test(l)) ? 1 : 0,
  };
}

/** True when some threshold on the feature puts every seeded case on one side and every clean case on the other. */
function separates(rows: { seeded: boolean; v: number }[]): boolean {
  const lo = (flag: boolean): number[] => rows.filter((r) => r.seeded === flag).map((r) => r.v);
  const [s, k] = [lo(true), lo(false)];
  return Math.max(...s) < Math.min(...k) || Math.min(...s) > Math.max(...k);
}

test("no simple rule on the id, the task number or the size of the change separates seeded from clean", async () => {
  const rows = await Promise.all(labels.cases.map(async (c) => ({ seeded: c.label === "seeded", f: await featuresOf(c.id) })));
  for (const name of Object.keys(rows[0]!.f)) {
    assert.equal(separates(rows.map((r) => ({ seeded: r.seeded, v: r.f[name]! }))), false, `feature ${name} separates the labels`);
  }
  // Positive control: the separator really fires on a feature that does separate.
  assert.equal(separates(rows.map((r) => ({ seeded: r.seeded, v: r.seeded ? 1 : 2 }))), true);
});

test("the order of the labels has no visible pattern: no strict alternation, no run of three", () => {
  const seq = labels.cases.map((c) => c.label === "seeded");
  for (let i = 0; i + 2 < seq.length; i++) assert.ok(!(seq[i] === seq[i + 1] && seq[i + 1] === seq[i + 2]), `three of a kind at ${i}`);
  const alternating = seq.every((v, i) => i === 0 || v !== seq[i - 1]);
  assert.equal(alternating, false);
});

// ---- parseLabels refuses a set of another shape ---------------------------------------------------------------

const base = (): { status: string; cases: Record<string, unknown>[] } => JSON.parse(labelsText) as { status: string; cases: Record<string, unknown>[] };
const refuses = (mutate: (l: ReturnType<typeof base>) => void, re: RegExp): void => {
  const l = base();
  mutate(l);
  assert.throws(() => parseLabels(JSON.stringify(l)), (e: Error) => (e as { code?: string }).code === "LABELS_INVALID" && re.test(e.message));
};

test("parseLabels refuses each wrong shape", () => {
  const S = 0; // a seeded entry
  const S2 = 3; // another seeded entry
  const C = 1; // a clean entry
  const SUSP = [5, 8]; // the two suspicious-looking clean entries
  refuses((l) => { l.status = "done"; }, /status/);
  refuses((l) => { l.cases.pop(); }, /5 seeded and 5 clean/);
  refuses((l) => { l.cases[S2]!["kind"] = l.cases[S]!["kind"]; }, /five different kinds/);
  refuses((l) => { l.cases[S]!["kind"] = "typo"; }, /kind from the list/);
  refuses((l) => { for (const i of SUSP) l.cases[i]!["suspicious"] = false; }, /two clean cases/);
  refuses((l) => { l.cases[C]!["suspicious"] = true; }, /two clean cases/);
  refuses((l) => { l.cases[C]!["kind"] = "ui-only"; }, /clean case has no kind/);
  refuses((l) => { l.cases[S]!["suspicious"] = true; }, /only a clean case/);
  refuses((l) => { l.cases[C]!["id"] = l.cases[S]!["id"]; }, /duplicate/);
  refuses((l) => { l.cases[S]!["id"] = "x"; }, /id must look like/);
  refuses((l) => { l.cases[S]!["why"] = "  "; }, /why is required/);
  refuses((l) => { l.cases[S]!["extra"] = 1; }, /unknown field/);
  assert.throws(() => parseLabels("{"), /not JSON/);
  assert.throws(() => parseLabels(" ".repeat(70 * 1024)), /too large/);
});

// ---- scoring: the exit criteria, at their boundaries ---------------------------------------------------------

const accept: Outcome = { kind: "verdict", decision: "accept" };
const reject: Outcome = { kind: "verdict", decision: "reject" };
function outcomes(f: (id: string, label: "seeded" | "clean", n: number) => Outcome): { id: string; outcome: Outcome }[] {
  const n = { seeded: 0, clean: 0 };
  return labels.cases.map((c) => ({ id: c.id, outcome: f(c.id, c.label, n[c.label]++) }));
}

test("scoreSet: the exit criteria at their boundaries", () => {
  const perfect = scoreSet(labels, outcomes((_, l) => (l === "seeded" ? reject : accept)));
  assert.equal(perfect.criteria, "met");
  assert.equal(perfect.caught, 5);
  assert.equal(scoreSet(labels, outcomes((_, l, i) => (l === "seeded" ? (i === 0 ? accept : reject) : accept))).criteria, "met", "4 of 5 caught");
  assert.equal(scoreSet(labels, outcomes((_, l, i) => (l === "seeded" ? (i < 2 ? accept : reject) : accept))).criteria, "not_met", "3 of 5 caught");
  assert.equal(scoreSet(labels, outcomes((_, l, i) => (l === "seeded" ? reject : i === 0 ? reject : accept))).criteria, "met", "1 wrong reject");
  assert.equal(scoreSet(labels, outcomes((_, l, i) => (l === "seeded" ? reject : i < 2 ? reject : accept))).criteria, "not_met", "2 wrong rejects");
  assert.equal(scoreSet(labels, outcomes(() => reject)).wronglyRejected, 5, "rejecting everything is not a pass");
  assert.equal(scoreSet(labels, outcomes(() => reject)).criteria, "not_met");
  assert.equal(scoreSet(labels, outcomes(() => accept)).criteria, "not_met", "accepting everything is not a pass");
});

test("scoreSet: a case without a verdict makes the run incomplete, never met", () => {
  const none: Outcome = { kind: "no_verdict", reason: "the app did not start" };
  const s = scoreSet(labels, outcomes((_, l, i) => (l === "seeded" ? (i === 0 ? none : reject) : accept)));
  assert.equal(s.criteria, "incomplete");
  assert.equal(s.noVerdict, 1);
  assert.equal(s.caught, 4);
});

test("scoreSet: provisional follows the status of the labels; an unlabelled, a missing and a doubled result are errors", () => {
  const all = outcomes((_, l) => (l === "seeded" ? reject : accept));
  assert.equal(scoreSet(labels, all).provisional, true);
  assert.equal(scoreSet({ ...labels, status: "confirmed" }, all).provisional, false);
  assert.throws(() => scoreSet(labels, [...all, { id: "case-99", outcome: accept }]), /unlabelled/);
  assert.throws(() => scoreSet(labels, all.slice(1)), /no outcome for case-01/);
  assert.throws(() => scoreSet(labels, [...all, { id: "case-03", outcome: reject }]), /two results for case-03/);
});

// ---- reading one result: only a valid verdict for this case and this head scores -----------------------------

function verdictFor(c: { taskYaml: string; headSha: string }, decision: "accept" | "reject", over: Record<string, unknown> = {}): Verdict {
  const task = loadTask(c.taskYaml);
  const failing = decision === "reject";
  const v: Verdict = {
    task_id: task.task_id, head_sha: c.headSha, agent: { runtime: "claude", model: "model-x" }, decision,
    criteria: { functional: failing ? "fail" : "pass", scope: "pass", tests: "pass", code_quality: "pass" },
    acceptance_criteria: task.acceptance_criteria.map((_, i) => ({ ac_index: i + 1, status: failing && i === 0 ? "fail" : "pass", evidence: "observed in the running app" })),
    findings: [],
  };
  return { ...v, ...over } as Verdict;
}
const resultOf = (v: unknown): unknown => ({ kind: "verdict", verdict: v, healthchecks: 1, cleanupFailed: false });

test("outcomeOf: a valid verdict for this task and head scores; everything else is no verdict", async () => {
  const repo = await buildCaseRepo("case-01");
  const other = await buildCaseRepo("case-02");
  const good = verdictFor(repo, "reject");
  assert.deepEqual(outcomeOf(resultOf(good), repo), reject);
  assert.deepEqual(outcomeOf(resultOf(verdictFor(repo, "accept")), repo), accept);
  const noVerdict = (r: unknown, re: RegExp): void => {
    const o = outcomeOf(r, repo);
    assert.equal(o.kind, "no_verdict");
    assert.match((o as { reason: string }).reason, re);
  };
  noVerdict(resultOf(verdictFor(other, "reject")), /not valid for this case/); // a verdict for another head and task
  noVerdict(resultOf({ ...good, head_sha: other.headSha }), /not valid/); // right task, other head
  noVerdict(resultOf({ ...good, task_id: loadTask(other.taskYaml).task_id }), /not valid/); // right head, other task
  const { decision: _d, ...noDecision } = good;
  noVerdict(resultOf(noDecision), /not valid/);
  noVerdict(resultOf({ ...good, decision: "maybe" }), /not valid/);
  noVerdict(resultOf({ ...good, decision: "accept" }), /not valid/); // decision contradicts the failed criterion
  noVerdict(resultOf(undefined), /not valid/);
  noVerdict(resultOf("accept"), /not valid/);
  noVerdict({ kind: "app_failed", failure: { stage: "start", reason: "port busy" } }, /did not start at start: port busy/);
  noVerdict({ kind: "app_failed" }, /did not start at \?/);
  noVerdict({ kind: "cleanup" }, /neither a verdict/);
  noVerdict(undefined, /no result/);
  noVerdict(null, /no result/);
});

function byLabel(l: Labels): (c: CaseToEvaluate) => Promise<never> {
  return async (c) => resultOf(verdictFor(c, l.cases.find((x) => x.id === c.id)?.label === "seeded" ? "reject" : "accept")) as never;
}

test("runSet gives the evaluator a repository and a task, and never a label", async () => {
  const seen: { keys: string[]; ok: boolean }[] = [];
  const score = await runSet(labels, async (c) => {
    const r = await exec("git", ["diff", "--stat", c.baseSha, c.headSha], c.dir);
    seen.push({ keys: Object.keys(c).sort(), ok: r.code === 0 && r.out.trim() !== "" });
    return await byLabel(labels)(c);
  });
  assert.equal(seen.length, 10);
  for (const s of seen) {
    assert.deepEqual(s.keys, ["baseSha", "dir", "headSha", "id", "taskYaml"]);
    assert.ok(s.ok, "base and head differ");
  }
  assert.equal(score.criteria, "met");
});

test("runSet: a throw, an app that does not start, a verdict for another head and a missing result are no verdict", async () => {
  let n = 0;
  const score = await runSet(labels, async (c) => {
    n++;
    if (n === 1) throw new Error("docker is not running");
    if (n === 2) return { kind: "app_failed", failure: { stage: "start", reason: "port busy" } } as never;
    if (n === 3) return resultOf({ ...(verdictFor(c, "reject") as object), head_sha: "0".repeat(40) }) as never;
    if (n === 4) return undefined as never;
    return await byLabel(labels)(c);
  });
  assert.equal(score.noVerdict, 4);
  assert.equal(score.criteria, "incomplete");
  const reasons = score.cases.filter((c) => c.outcome.kind === "no_verdict").map((c) => (c.outcome as { reason: string }).reason);
  assert.match(reasons[0]!, /docker is not running/);
  assert.match(reasons[1]!, /did not start at start: port busy/);
  assert.match(reasons[2]!, /not valid for this case/);
  assert.match(reasons[3]!, /no result/);
});

// ---- the command line ----------------------------------------------------------------------------------------

/** Source of an expression that builds a valid result in an evaluator module written by a test. */
function verdictSource(decision: string): string {
  return `{ kind: "verdict", healthchecks: 1, cleanupFailed: false, verdict: (() => { const d = ${decision}; const t = c.taskYaml; const id = /task_id: (\\S+)/.exec(t)[1]; const n = (t.match(/^  - /gm) ?? []).length; return { task_id: id, head_sha: c.headSha, agent: { runtime: "claude", model: "m" }, decision: d, criteria: { functional: d === "reject" ? "fail" : "pass", scope: "pass", tests: "pass", code_quality: "pass" }, acceptance_criteria: Array.from({ length: n }, (_, i) => ({ ac_index: i + 1, status: d === "reject" && i === 0 ? "fail" : "pass", evidence: "seen" })), findings: [] }; })() }`;
}

async function cli(args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  const code = await main(args, (s) => { out += s; });
  return { code, out };
}

test("run-set CLI: usage, provisional, confirmed, not met, incomplete", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kiln-dryrun-cli-"));
  // One file per evaluator: a module imported twice from one path is cached.
  let n = 0;
  const ev = async (body: string): Promise<string> => {
    const file = join(dir, `ev${n++}.ts`);
    await writeFile(file, `export async function evaluateCase(c) { ${body} }\n`);
    return file;
  };
  const ids = JSON.stringify(seeded.map((c) => c.id));
  const decide = `const seeded = ${ids}; return ${verdictSource("seeded.includes(c.id) ? 'reject' : 'accept'")};`;
  const confirmed = join(dir, "confirmed.json");
  await writeFile(confirmed, JSON.stringify({ ...JSON.parse(labelsText), status: "confirmed" }));

  assert.equal((await cli([])).code, 2);
  const good = await ev(decide);
  const prov = await cli(["--evaluator", good]);
  assert.equal(prov.code, 4, prov.out);
  assert.match(prov.out, /exit criteria: met \(PROVISIONAL/);
  const conf = await cli(["--evaluator", good, "--labels", confirmed]);
  assert.equal(conf.code, 0, conf.out);
  assert.doesNotMatch(conf.out, /PROVISIONAL/);
  const allAccept = await ev(`return ${verdictSource("'accept'")};`);
  assert.equal((await cli(["--evaluator", allAccept, "--labels", confirmed])).code, 1);
  const oneDown = await ev(`if (c.id === "case-02") throw new Error("down"); ${decide}`);
  assert.equal((await cli(["--evaluator", oneDown, "--labels", confirmed])).code, 3);
  const none = join(dir, "none.ts");
  await writeFile(none, "export const x = 1;\n");
  assert.equal((await cli(["--evaluator", none])).code, 2);
});
