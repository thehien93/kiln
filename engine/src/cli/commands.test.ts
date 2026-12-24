import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { COST_EVENT, reserveWithBudget, writeBudgetSnapshot } from "../budget/index.ts";
import { resolveLimits } from "../contract/index.ts";
import { Store } from "../store/index.ts";
import { activeSwitch, listSwitches } from "../run/switches.ts";
import { handoffOf, makeEnv, planWith, resultOf } from "../run/test-kit.ts";
import type { Env } from "../run/test-kit.ts";
import { runCli } from "./commands.ts";
import type { CliContext } from "./commands.ts";

const NOW = new Date("2026-12-06T10:00:00Z");
const cleanup: (() => void)[] = [];
afterEach(() => { for (const c of cleanup.splice(0)) c(); });

function cli(over: Partial<CliContext> = {}): { out: string[]; err: string[]; run: (...a: string[]) => Promise<number>; home: string } {
  const home = mkdtempSync(join(tmpdir(), "kiln-cli-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const out: string[] = [];
  const err: string[] = [];
  const ctx: CliContext = { env: {}, cwd: "/nowhere", clock: () => NOW, ...over };
  return { out, err, home, run: (...a) => runCli(a, { stdout: (s) => void out.push(s), stderr: (s) => void err.push(s) }, ctx) };
}

async function withEnv(setup: (e: Env) => void): Promise<{ c: ReturnType<typeof cli>; e: Env; opened: unknown[] }> {
  const e = await makeEnv({ steps: 1 });
  cleanup.push(() => e.close());
  setup(e);
  const opened: unknown[] = [];
  const c = cli({ open: async (o) => { opened.push(o); return { deps: e.deps, close: () => undefined }; } });
  return { c, e, opened };
}

test("kiln pause sets the flag and kiln resume removes it, for one project or all", async () => {
  const c = cli();
  assert.equal(await c.run("pause", "--home", c.home), 0);
  assert.ok(activeSwitch(c.home, "any"));
  assert.equal(await c.run("resume", "--home", c.home), 0);
  assert.equal(activeSwitch(c.home, "any"), undefined);
  mkdirSync(join(c.home, "projects", "p1"), { recursive: true });
  assert.equal(await c.run("pause", "--project", "p1", "--home", c.home), 0);
  assert.equal(activeSwitch(c.home, "p2"), undefined);
  assert.ok(activeSwitch(c.home, "p1"));
  assert.match(c.out.join(""), /paused \(pause\.p1\)/);
});

test("kiln resume with nothing set says so and succeeds", async () => {
  const c = cli();
  assert.equal(await c.run("resume", "--home", c.home), 0);
  assert.match(c.out.join(""), /no pause flag was set/);
});

test("bad usage exits 2 and says what was wrong", async () => {
  const c = cli();
  assert.equal(await c.run("run"), 2);
  assert.equal(await c.run("run", "a.yaml", "b.yaml"), 2);
  assert.equal(await c.run("run", "a.yaml", "--nope"), 2);
  assert.equal(await c.run("pause", "extra"), 2);
  assert.match(c.err.join(""), /expected exactly one task\.yaml/);
});

test("kiln run maps the end of the task to an exit code and one line of output", async () => {
  const done = await withEnv((e) => { e.script = (i) => resultOf({ handoff: handoffOf(i, { completed_steps: ["plan#1"], status: "done" }) }); });
  assert.equal(await done.c.run("run", "task.yaml", "--repo", "/r", "--base", "main", "--plan", "p.json", "--allow", "x.example:443"), 0);
  assert.match(done.c.out.join(""), /^kiln: done: complete/);
  const o = done.opened[0] as { taskFile: string; repo: string; planFile: string; allow: string[] };
  assert.deepEqual([o.taskFile, o.repo, o.planFile, o.allow], ["task.yaml", "/r", "p.json", ["x.example:443"]]);

  const blocked = await withEnv((e) => { e.script = () => resultOf({ exitReason: "config_error", detail: "unknown model" }); });
  assert.equal(await blocked.c.run("run", "task.yaml"), 4);
  assert.match(blocked.c.out.join(""), /blocked: env_error/);

  const paused = await withEnv((e) => e.setSwitch({ name: "pause", source: "kiln pause", at: "t", by: "ann" }));
  assert.equal(await paused.c.run("run", "task.yaml"), 3);
});

test("kiln run without a contract runs the planner first and exits 0 when the task is done", async () => {
  const e = await makeEnv({ steps: 1, frozen: false });
  cleanup.push(() => e.close());
  e.script = (input) => input.stage === "plan" ? resultOf({ plan: planWith(1) }) : resultOf({ handoff: handoffOf(input, { completed_steps: ["plan#1"], status: "done" }) });
  const c = cli({ open: async () => ({ deps: e.deps, close: () => undefined }) });
  assert.equal(await c.run("run", "task.yaml"), 0);
  assert.deepEqual(e.calls.agent.map((i) => i.stage), ["plan", "implement"]);
});

test("an error while opening the runtime is reported on stderr with exit 1", async () => {
  const c = cli({ open: async () => { throw new Error("set ANTHROPIC_API_KEY"); } });
  assert.equal(await c.run("run", "task.yaml"), 1);
  assert.match(c.err.join(""), /kiln run: set ANTHROPIC_API_KEY/);
});

test("the real binary: pause and resume work, and help lists the commands", async () => {
  const main = fileURLToPath(new URL("../main.ts", import.meta.url));
  const home = mkdtempSync(join(tmpdir(), "kiln-bin-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const kiln = (...args: string[]): Promise<{ code: number; stdout: string }> => new Promise((resolve) => {
    execFile(process.execPath, [main, ...args], { env: {} }, (err, stdout) => resolve({ code: err === null ? 0 : (err.code as number), stdout }));
  });
  assert.equal((await kiln("pause", "--home", home)).code, 0);
  assert.ok(existsSync(join(home, "kill-switch", "pause")));
  assert.equal((await kiln("resume", "--home", home)).code, 0);
  assert.ok(!existsSync(join(home, "kill-switch", "pause")));
  assert.match((await kiln("--help")).stdout, /run <task\.yaml>[\s\S]*pause[\s\S]*resume/);
});

test("pause and resume --project refuse a project this home has never seen, and write nothing", async () => {
  const c = cli();
  mkdirSync(join(c.home, "projects", "known"), { recursive: true });
  assert.equal(await c.run("pause", "--project", "typo", "--home", c.home), 1);
  assert.match(c.err.join(""), /unknown project "typo"/);
  assert.deepEqual(listSwitches(c.home), []);
  assert.equal(await c.run("resume", "--project", "typo", "--home", c.home), 1);
  assert.equal(await c.run("pause", "--project", "../known", "--home", c.home), 1, "an id that is not a safe name is refused too");
  assert.equal(await c.run("pause", "--project", "known", "--home", c.home), 0);
});

test("pause records who and when, and the flag is still there for a new process", async () => {
  const c = cli({ env: { USER: "ann" } });
  mkdirSync(join(c.home, "projects", "p1"), { recursive: true });
  assert.equal(await c.run("pause", "--project", "p1", "--home", c.home), 0);
  assert.match(c.out.join(""), /by ann at 2026-12-06T10:00:00.000Z/);
  const script = `import { listSwitches } from ${JSON.stringify(new URL("../run/switches.ts", import.meta.url).href)};\nprocess.stdout.write(JSON.stringify(listSwitches(process.argv[1])));`;
  const out = await new Promise<string>((res, rej) => execFile(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", script, c.home], { env: {} }, (e, so) => (e ? rej(e) : res(so))));
  assert.deepEqual(JSON.parse(out), [{ name: "pause.p1", source: "kiln pause", at: "2026-12-06T10:00:00.000Z", by: "ann" }]);
});

test("KILN_USER wins over USER as the name recorded", async () => {
  const c = cli({ env: { USER: "ann", KILN_USER: "ops-bot" } });
  assert.equal(await c.run("pause", "--home", c.home), 0);
  assert.equal(listSwitches(c.home)[0]?.by, "ops-bot");
});

const TEMPLATE = readFileSync(new URL("../../../kit/templates/.kiln/project.yaml", import.meta.url), "utf8");
function projectDir(id: string, limits = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "kiln-cli-proj-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".kiln"));
  writeFileSync(join(dir, ".kiln", "project.yaml"), `${TEMPLATE.replace(/^id:.*$/m, `id: ${id}`)}\n${limits}`);
  return dir;
}

test("pause --project works before the first run when ./.kiln/project.yaml has that id, and shows the limit in force", async () => {
  const cwd = projectDir("p1", "limits: { daily_budget_usd: 12.5, budget_time_zone: Asia/Ho_Chi_Minh }\n");
  const c = cli({ cwd });
  assert.equal(await c.run("pause", "--project", "p1", "--home", c.home), 0);
  assert.match(c.out.join(""), /daily budget: 0\.0000 USD spent or reserved of 12\.5 USD for the day 2026-12-05T17:00:00\.000Z to 2026-12-06T17:00:00\.000Z, time zone Asia\/Ho_Chi_Minh \(from \.kiln\/project\.yaml here\)/);
  assert.ok(activeSwitch(c.home, "p1"));
});

test("a project file with another id is not a way in: the project stays unknown", async () => {
  const c = cli({ cwd: projectDir("other") });
  assert.equal(await c.run("pause", "--project", "p1", "--home", c.home), 1);
  assert.deepEqual(listSwitches(c.home), []);
});

test("pause and resume print the spent amount, the limit, the zone and that the default is a default", async () => {
  const cwd = projectDir("p1");
  const c = cli({ cwd });
  const store = Store.open(join(c.home, "kiln.sqlite"), { clock: () => new Date("2026-12-06T09:00:00Z") });
  store.createTask({ id: "p1#1", project: "p1", maxRuns: 5 });
  const got = reserveWithBudget({ store, limits: resolveLimits({}), project: "p1", taskId: "p1#1", role: "implement", now: new Date("2026-12-06T09:00:00Z"), activeSwitch: () => undefined });
  assert.ok(got.allowed);
  store.appendEvent({ taskId: "p1#1", runId: got.run.id, type: COST_EVENT, payload: { usd: 3.25 } });
  store.finishRun(got.run.id, "done");
  store.close();
  for (const cmd of ["pause", "resume"]) {
    c.out.length = 0;
    assert.equal(await c.run(cmd, "--project", "p1", "--home", c.home), 0);
    assert.match(c.out.join(""), /daily budget: 3\.2500 USD spent or reserved of 100 USD \(default: the project file sets none\) for the day 2026-12-06T00:00:00\.000Z to 2026-12-07T00:00:00\.000Z, time zone UTC \(default\)/, cmd);
  }
});

test("without a project file the limit comes from the snapshot of the last run, and says so", async () => {
  const c = cli({ cwd: "/nowhere" });
  mkdirSync(join(c.home, "projects", "p1"), { recursive: true });
  assert.equal(await c.run("pause", "--project", "p1", "--home", c.home), 0);
  assert.match(c.out.join(""), /daily budget: not shown/);
  writeBudgetSnapshot(c.home, "p1", resolveLimits({ limits: { daily_budget_usd: 7 } }));
  c.out.length = 0;
  assert.equal(await c.run("resume", "--project", "p1", "--home", c.home), 0);
  assert.match(c.out.join(""), /of 7 USD for the day .*time zone UTC \(default\) \(as of the last run\)/);
});

test("a snapshot that is not what Kiln wrote is ignored", async () => {
  const c = cli({ cwd: "/nowhere" });
  mkdirSync(join(c.home, "projects", "p1"), { recursive: true });
  for (const bad of ["{", JSON.stringify({ daily_budget_usd: "7" }), JSON.stringify({ daily_budget_usd: 7, run_budget_usd: 1, budget_time_zone: "Mars/X", budget_defaulted: { daily_budget_usd: true, budget_time_zone: true } })]) {
    writeFileSync(join(c.home, "projects", "p1", "budget.json"), bad);
    c.out.length = 0;
    assert.equal(await c.run("pause", "--project", "p1", "--home", c.home), 0);
    assert.match(c.out.join(""), /daily budget: not shown/, bad);
  }
});
