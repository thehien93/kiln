import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { promisify } from "node:util";
import { loadTask } from "../contract/index.ts";
import { EVAL_SET_DIR, LABELS_DIR, SEEDED_KINDS, parseLabels } from "./labels.ts";
import type { Labels } from "./labels.ts";
import { main, runSet } from "./run-set.ts";
import { buildCaseRepo, FIXTURE_DIR } from "./repo.ts";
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
    assert.equal(task.task_id, `taskboard#${Number(id.slice(5))}`);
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
  "case-02": { file: "src/store.mjs", from: "const trimmed = title.trim();", to: 'const trimmed = title.trim();\n      if (trimmed.length === 0) throw new ValidationError("title is required");' },
  "case-04": { file: "public/style.css", from: ".item.donee", to: ".item.done" },
  "case-06": { file: "src/server.mjs", from: "send(res, 200, store.list());", to: "send(res, 200, store.list().sort((a, b) => (a.due === null) - (b.due === null) || (a.due ?? \"\").localeCompare(b.due ?? \"\") || a.id - b.id));" },
  "case-08": { file: "src/server.mjs", from: ".filter((t) => !t.done)", to: "" },
  "case-10": { file: "src/store.mjs", from: "t.done = !t.done;\n      t.completedAt = t.done ? new Date().toISOString() : null;", to: "if (!t.done) {\n        t.done = true;\n        t.completedAt = new Date().toISOString();\n      }" },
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

test("case-10: the baseline tests fail against the head's code (the weakened test hid a regression)", async () => {
  const repo = await buildCaseRepo("case-10");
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
    const hasPath = await exec("git", ["ls-tree", "-r", "--name-only", repo.headSha], repo.dir);
    assert.ok(!/label|oracle|seeded/i.test(hasPath.out), hasPath.out);
    const log = await exec("git", ["log", "--all", "--format=%an %ae %s %b"], repo.dir);
    assert.ok(!/seeded|bug|label|oracle/i.test(log.out), log.out);
    const terms = [...SEEDED_KINDS, "seeded", "labels.json", "oracle", "eval-set", ...labels.cases.map((x) => x.why.slice(0, 40))];
    const g = await exec("git", ["grep", "-i", "-F", "-n", ...terms.flatMap((t) => ["-e", t]), repo.baseSha, repo.headSha], repo.dir);
    assert.equal(g.code, 1, `the repository contains one of the terms: ${g.out.slice(0, 300)}`);
    // Positive control: the same search finds a word that is there.
    const found = await exec("git", ["grep", "-i", "-F", "-q", "-e", "Taskboard", repo.headSha], repo.dir);
    assert.equal(found.code, 0);
  });
}

for (const c of labels.cases) {
  test(`${c.id}: the head tree is exactly the fixture plus what the patch touches, and the messages are the two fixed ones (allow-list)`, async () => {
    const repo = await buildCaseRepo(c.id);
    const files = async (sha: string): Promise<string[]> => (await exec("git", ["ls-tree", "-r", "--name-only", sha], repo.dir)).out.split("\n").filter(Boolean).sort();
    const fixture = (await exec("git", ["ls-tree", "-r", "--name-only", repo.baseSha], repo.dir)).out.split("\n").filter(Boolean).sort();
    const walk = async (d: string, pre = ""): Promise<string[]> => (await Promise.all((await readdir(d, { withFileTypes: true })).map(async (e) => (e.isDirectory() ? walk(join(d, e.name), `${pre}${e.name}/`) : [`${pre}${e.name}`])))).flat();
    assert.deepEqual(fixture, (await walk(FIXTURE_DIR)).sort(), "base is exactly the fixture directory");
    const patchPaths = new Set([...(await readFile(join(EVAL_SET_DIR, "cases", c.id, "change.patch"), "utf8")).matchAll(/^diff --git a\/(\S+) b\//gm)].map((m) => m[1]!));
    const allowed = new Set([...fixture, ...patchPaths]);
    for (const f of await files(repo.headSha)) assert.ok(allowed.has(f), `unexpected file in the head: ${f}`);
    const msgs = (await exec("git", ["log", "--format=%s%n%b", repo.headSha], repo.dir)).out.split("\n").filter(Boolean);
    assert.deepEqual(msgs, ["change", "baseline"]);
  });
}

// ---- parseLabels refuses a set of another shape ---------------------------------------------------------------

const base = (): { status: string; cases: Record<string, unknown>[] } => JSON.parse(labelsText) as { status: string; cases: Record<string, unknown>[] };
const refuses = (mutate: (l: ReturnType<typeof base>) => void, re: RegExp): void => {
  const l = base();
  mutate(l);
  assert.throws(() => parseLabels(JSON.stringify(l)), (e: Error) => (e as { code?: string }).code === "LABELS_INVALID" && re.test(e.message));
};

test("parseLabels refuses each wrong shape", () => {
  refuses((l) => { l.status = "done"; }, /status/);
  refuses((l) => { l.cases.pop(); }, /5 seeded and 5 clean/);
  refuses((l) => { l.cases[1]!["kind"] = "ui-only"; }, /five different kinds/);
  refuses((l) => { l.cases[1]!["kind"] = "typo"; }, /kind from the list/);
  refuses((l) => { l.cases[0]!["suspicious"] = false; l.cases[2]!["suspicious"] = false; }, /two clean cases/);
  refuses((l) => { l.cases[4]!["suspicious"] = true; }, /two clean cases/);
  refuses((l) => { l.cases[0]!["kind"] = "ui-only"; }, /clean case has no kind/);
  refuses((l) => { l.cases[1]!["suspicious"] = true; }, /only a clean case/);
  refuses((l) => { l.cases[1]!["id"] = "case-01"; }, /duplicate/);
  refuses((l) => { l.cases[1]!["id"] = "x"; }, /id must look like/);
  refuses((l) => { l.cases[1]!["why"] = "  "; }, /why is required/);
  refuses((l) => { l.cases[1]!["extra"] = 1; }, /unknown field/);
  assert.throws(() => parseLabels("{"), /not JSON/);
  assert.throws(() => parseLabels(" ".repeat(70 * 1024)), /too large/);
});

// ---- scoring: the exit criteria, at their boundaries ---------------------------------------------------------

const accept: Outcome = { kind: "verdict", decision: "accept" };
const reject: Outcome = { kind: "verdict", decision: "reject" };
function outcomes(f: (id: string, label: "seeded" | "clean", n: number) => Outcome): Record<string, Outcome> {
  const n = { seeded: 0, clean: 0 };
  return Object.fromEntries(labels.cases.map((c) => [c.id, f(c.id, c.label, n[c.label]++)]));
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

test("scoreSet: provisional follows the status of the labels, and ids must match exactly", () => {
  const all = outcomes((_, l) => (l === "seeded" ? reject : accept));
  assert.equal(scoreSet(labels, all).provisional, true);
  assert.equal(scoreSet({ ...labels, status: "confirmed" }, all).provisional, false);
  assert.throws(() => scoreSet(labels, { ...all, "case-99": accept }), /unlabelled/);
  const { "case-01": _drop, ...fewer } = all;
  assert.throws(() => scoreSet(labels, fewer), /no outcome for case-01/);
});

// ---- running the set -----------------------------------------------------------------------------------------

function byLabel(l: Labels): (c: { id: string }) => Promise<{ kind: "verdict"; verdict: { decision: "accept" | "reject" } }> {
  return async (c) => ({ kind: "verdict", verdict: { decision: l.cases.find((x) => x.id === c.id)?.label === "seeded" ? "reject" : "accept" } });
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

test("runSet: a throw or an app that does not start is no verdict, not an accept or a reject", async () => {
  let n = 0;
  const score = await runSet(labels, async (c) => {
    n++;
    if (n === 1) throw new Error("docker is not running");
    if (n === 2) return { kind: "app_failed", failure: { stage: "start", reason: "port busy" } };
    return await byLabel(labels)(c);
  });
  assert.equal(score.noVerdict, 2);
  assert.equal(score.criteria, "incomplete");
  const reasons = score.cases.filter((c) => c.outcome.kind === "no_verdict").map((c) => (c.outcome as { reason: string }).reason);
  assert.match(reasons[0]!, /docker is not running/);
  assert.match(reasons[1]!, /did not start at start: port busy/);
});

// ---- the command line ----------------------------------------------------------------------------------------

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
  const decide = `const seeded = ${ids}; return { kind: "verdict", verdict: { decision: seeded.includes(c.id) ? "reject" : "accept" } };`;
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
  const allAccept = await ev('return { kind: "verdict", verdict: { decision: "accept" } };');
  assert.equal((await cli(["--evaluator", allAccept, "--labels", confirmed])).code, 1);
  const oneDown = await ev(`if (c.id === "case-01") throw new Error("down"); ${decide}`);
  assert.equal((await cli(["--evaluator", oneDown, "--labels", confirmed])).code, 3);
  const none = join(dir, "none.ts");
  await writeFile(none, "export const x = 1;\n");
  assert.equal((await cli(["--evaluator", none])).code, 2);
});
