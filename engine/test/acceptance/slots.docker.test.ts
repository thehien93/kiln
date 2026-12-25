// Week 2 acceptance, spec 7.4 I11 and spec 11 "Isolation 1 slot: port + DB riêng", through `openRuntime` + `runTask` with two slots of one project
// running at the same time.
// 2u: the agent leaves a daemon in the runner (it writes a heartbeat; the agent counts it, and the verify refuses a task without it: the
// control). While the evaluator grades, the daemon is dead: the spec says "daemon để lại trong container runner không sửa được DB/evidence lúc
// evaluator chấm", and a dead process cannot. 9b: while an evaluator's app runs, the other slot's runner reaches none of the containers of its
// network (app, database, proxy, runner), and the slot's own runner reaches its own app.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { EvalBox } from "../../src/evaluate/container.ts";
import { ensureVerifyImage } from "../../src/verify/index.ts";
import { docker } from "../../src/workspace/docker-cli.ts";
import { leftovers, setupTestEnv } from "../workspace/docker-helpers.ts";
import type { TestEnv } from "../workspace/docker-helpers.ts";
import { runTask } from "../../src/run/loop.ts";
import type { TaskEnd } from "../../src/run/types.ts";
import { verdictOf } from "../../src/run/test-kit.ts";
import { agentSource, openCase, PROJECT, REACH, slotOf } from "../run/services-kit.ts";

const APP = [
  'import { createServer } from "node:http";',
  'createServer((_q, r) => r.end("ok")).listen(Number(process.env.PORT), "0.0.0.0");',
].join("\n") + "\n";
const MAKE = `START_CMD = node app.mjs\nHEALTHCHECK_CMD = node -e "fetch('http://127.0.0.1:'+process.env.PORT).then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"`;
const V3 = `test "$(cat src/hb-at-end.txt)" -ge 3 && node -e "${REACH}" && sleep 4`;
const AGENT = agentSource
  .replace('import { mkdirSync, readFileSync, writeFileSync } from "node:fs";', 'import { spawn } from "node:child_process";\nimport { mkdirSync, readFileSync, writeFileSync } from "node:fs";')
  .replace('writeFileSync("/work/src/step1.txt", "step 1\\n");', `writeFileSync("/work/src/step1.txt", "step 1\\n");
spawn("sh", ["-c", "while :; do echo x >> /tmp/hb.log; sleep 0.2; done"], { detached: true, stdio: "ignore" }).unref();
await new Promise((r) => setTimeout(r, 1500));
writeFileSync("/work/src/hb-at-end.txt", String(readFileSync("/tmp/hb.log", "utf8").split("\\n").length - 1) + "\\n");`);
const ALIVE = 'for f in /proc/[0-9]*/cmdline; do tr "\\0" " " < "$f"; echo; done | grep -c "hb[.]log" || true';

let t: TestEnv;
let verifyImage: string;
before(async () => {
  t = await setupTestEnv();
  verifyImage = await ensureVerifyImage({ tag: `kiln-verify-test:${t.id}`, labels: t.labels });
}, { timeout: 30 * 60_000 });
after(async () => {
  await docker(["image", "rm", verifyImage], { timeoutMs: 120_000 }).catch(() => undefined);
  await t.cleanup();
  assert.deepEqual(await leftovers(t.id), [], "nothing labelled for this test is left");
});

type Slot = Awaited<ReturnType<typeof slotOf>>;
const exec = async (container: string, argv: string[]): Promise<{ ok: boolean; out: string }> => {
  try { return { ok: true, out: (await docker(["exec", container, ...argv], { timeoutMs: 60_000 })).trim() }; } catch { return { ok: false, out: "" }; }
};
// The runner is stopped while the evaluator grades, so the vantage point inside the slot network is its database container.
const reaches = async (from: Slot, host: string, port: number): Promise<boolean> => (await exec(from.db.name, ["timeout", "3", "bash", "-c", `exec 3<>/dev/tcp/${host}/${port}`])).ok;
async function members(slot: Slot): Promise<{ name: string; ip: string }[]> {
  const raw = await docker(["network", "inspect", slot.network, "--format", "{{range .Containers}}{{.Name}} {{.IPv4Address}}\n{{end}}"], { timeoutMs: 60_000 });
  return raw.split("\n").filter(Boolean).map((l) => ({ name: l.split(" ")[0]!, ip: l.split(" ")[1]!.split("/")[0]! }));
}

test("two slots of one project: a daemon of the runner is dead while the evaluator grades, and the networks of the slots are closed to each other", { timeout: 40 * 60_000 }, async () => {
  const seen: string[] = [];
  const failures: string[] = [];
  const guarded = (f: () => Promise<void>) => async (): Promise<void> => { try { await f(); } catch (e) { failures.push(String((e as Error).message)); } };
  const open = (n: number, hook: () => Promise<void>) => openCase(t, verifyImage, {
    n, services: "\n  services: [postgres]", agent: AGENT, v3: V3, files: { "app.mjs": APP }, make: MAKE, fakeEvaluator: false,
    open: {
      evaluatorApi: { ensureEvalImage: async () => "kiln-eval-unused", reviewContract: async () => ({ decision: "agree", objections: [], cleanupFailed: false }) },
      evaluatorForTests: { runEvaluator: async (i) => { await guarded(hook)(); return { verdict: { ...verdictOf(i.headSha, "accept"), task_id: `${PROJECT}#${n}` }, box: undefined as unknown as EvalBox }; } },
    },
  });
  let slotA!: Slot;
  let slotB!: Slot;
  // A barrier: both apps answer in their own slot (each side publishes that fact), and only then does each side try the other's containers.
  // A second one keeps each app up until the other side has finished trying.
  const gate = (): { open: (v?: number) => void; wait: Promise<number> } => { let open!: (v?: number) => void; const wait = new Promise<number>((r) => { open = (v = 0) => r(v); }); return { open, wait }; };
  const answered = { A: gate(), B: gate() };
  const finished = { A: gate(), B: gate() };
  const within = async <T>(p: Promise<T>, what: string): Promise<T> => await Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`barrier timed out: ${what}`)), 240_000))]);
  const check = async (me: Slot, other: Slot, label: "A" | "B"): Promise<void> => {
    const peer = label === "A" ? "B" : "A";
    const mine = await members(me);
    assert.equal(mine.some((m) => m.name === me.db.name), true, `${label}: the vantage point is on the network`);
    assert.notEqual(me.network, other.network);
    assert.ok(mine.some((m) => m.name.includes("app")) || mine.length >= 4, `${label}: the app of the evaluation is on the slot network: ${JSON.stringify(mine)}`);
    const app = mine.find((m) => m.name !== me.runner.name && m.name !== me.proxy.name && m.name !== me.db.name);
    assert.ok(app !== undefined, `${label}: an app container is on the network of the slot: ${JSON.stringify(mine)}`);
    const env = (await docker(["inspect", "-f", "{{range .Config.Env}}{{println .}}{{end}}", app.name], { timeoutMs: 60_000 })).split("\n");
    const appPort = Number(env.find((l) => l.startsWith("PORT="))?.slice(5));
    assert.ok(appPort > 0, `${label}: the app has a PORT: ${env.filter((l) => !/KEY|TOKEN|PASS/i.test(l)).join(" ")}`);
    assert.equal(await reaches(me, app.ip, appPort), true, `${label}: control: the database container of the slot reaches its own app on ${appPort}: ${JSON.stringify(mine)}`);
    answered[label].open(appPort);
    const peerPort = await within(answered[peer].wait, `the app of slot ${peer} answers`);
    const theirs = await members(other);
    const otherApp = theirs.find((m) => m.name !== other.runner.name && m.name !== other.proxy.name && m.name !== other.db.name);
    assert.ok(otherApp !== undefined, `${label}: the app of the other slot is up while this side tries it: ${JSON.stringify(theirs)}`);
    for (const m of theirs) for (const port of [appPort, peerPort, 3000, 5432, 3128]) assert.equal(await reaches(me, m.ip, port), false, `${label}: ${me.db.name} reached ${m.name}:${port} of the other slot`);
    for (const m of mine) assert.equal(mine.filter((x) => x.ip === m.ip).length, 1);
    assert.equal(theirs.some((m) => mine.some((x) => x.ip === m.ip)), false, `${label}: the networks share an address`);
    // 2u: the runner (and the daemon of the agent in it) is not running while the evaluator grades. If it ran, no daemon may be in it.
    const state = (await docker(["inspect", "-f", "{{.State.Running}}", me.runner.name], { timeoutMs: 60_000 })).trim();
    if (state === "true") assert.equal(Number((await exec(me.runner.name, ["sh", "-c", ALIVE])).out), 0, `${label}: a daemon of the agent is alive in the runner during the evaluation`);
    else assert.equal(state, "false");
    finished[label].open();
    await within(finished[peer].wait, `slot ${peer} finished its tries`);
    seen.push(label);
  };
  const a = await open(31, async () => { await check(slotA, slotB, "A"); });
  const b = await open(32, async () => { await check(slotB, slotA, "B"); });
  try {
    slotA = await slotOf(a.rt.deps.workspace);
    slotB = await slotOf(b.rt.deps.workspace);
    const ends: (TaskEnd | undefined)[] = await Promise.all([runTask(a.rt.deps), runTask(b.rt.deps)]);
    assert.deepEqual(failures, [], "what the samples found");
    assert.deepEqual(ends.map((e) => e?.status), ["done", "done"], JSON.stringify(ends));
    assert.deepEqual(seen.sort(), ["A", "B"], "both evaluations were sampled");
  } finally {
    await a.finish();
    await b.finish();
  }
});
