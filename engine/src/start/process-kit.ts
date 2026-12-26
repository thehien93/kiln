import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach } from "node:test";
import { Store } from "../store/index.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import type { FixtureFiles } from "../verify/test-fixture.ts";
import { seedNet, ticket } from "./fake-net.ts";
import { until } from "./testkit.ts";

// Helpers of the process tests. The child is the production entry (`kiln start`) with fakes at the outer edge only: GitHub and the model behind `fetch`, docker, the agent.
const CHILD = fileURLToPath(new URL("./start-child.ts", import.meta.url));
const alive: ChildProcess[] = [];
afterEach(() => { for (const c of alive.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill("SIGKILL"); });

export const PROJECT = `kiln: 1
id: site
repo: { path: /x, remote: github.com/acme/site, base_branch: main }
commands: { setup_install: make -f Makefile setup-install, setup_generate: make -f Makefile setup-generate, start: make start, healthcheck: make health, verify: scripts/verify }
workspace: { ports: { app: 3000 } }
agents: { implement: { runtime: claude, model: claude-opus-4-5 }, evaluate: { runtime: claude, model: claude-sonnet-4-6 } }
tracker: { kind: github-issues, query: { labels: [kiln:ready] }, states: { claimed: kiln:running, review: kiln:review, blocked: kiln:blocked } }
`;

export type Scenario = { /** Runs the real loop in the real docker pool on these test resources (start-child.ts). */ docker?: DockerScenario; lockRenewMs?: number; killOnce?: string; blockOnce?: boolean; branches?: Record<string, string>; rejectOnce?: string[]; hold?: boolean; fence?: boolean; finished?: { pr: number; sha: string } };
/** What a test of the whole engine gives the child: the labels and images of its own docker resources, the plan, and the bare repository the branches go to. */
export type DockerScenario = { labels: Record<string, string>; image: string; verifyImage: string; evalImage: string; remote: string; agentBinary: string };
export type Rig = { home: string; net: string; project: string; scenario: Scenario & { keyFile: string }; cleanup: () => Promise<void> };
export type Child = { proc: ChildProcess; out: string[]; err: string[]; exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }> };

export async function rig(issues: number[], sc: Scenario = {}, text: string = PROJECT, files: FixtureFiles = {}): Promise<Rig> {
  const dir = mkdtempSync(join(tmpdir(), "kiln-real-"));
  const fixture = await buildFixture({ ".kiln/project.yaml": text, ...files });
  const project = join(dir, "project");
  execFileSync("git", ["clone", "-q", fixture.project.engineGit, project]);
  const keyFile = join(dir, "app.pem");
  writeFileSync(keyFile, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }), { mode: 0o600 });
  const net = join(dir, "net");
  execFileSync("mkdir", ["-p", net]);
  seedNet(net, issues.map((n) => ticket(n, `Task number ${n}`)));
  return { home: join(dir, "home"), net, project, scenario: { ...sc, keyFile }, cleanup: fixture.cleanup };
}

export function start(r: Rig): Child {
  const file = join(r.net, "scenario.json");
  writeFileSync(file, JSON.stringify(r.scenario));
  const proc = spawn(process.execPath, [CHILD, r.home, r.project, r.net, file], { env: { PATH: process.env["PATH"] ?? "", ...(r.scenario.docker === undefined ? {} : { HOME: process.env["HOME"] ?? "" }) }, stdio: ["ignore", "pipe", "pipe"] });
  alive.push(proc);
  const out: string[] = [];
  const err: string[] = [];
  proc.stdout!.on("data", (d: Buffer) => out.push(d.toString()));
  proc.stderr!.on("data", (d: Buffer) => err.push(d.toString()));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => proc.on("exit", (code, signal) => res({ code, signal })));
  return { proc, out, err, exit };
}
export const lines = (r: Rig, name: string): string[] => (existsSync(join(r.net, name)) ? readFileSync(join(r.net, name), "utf8").split("\n").filter(Boolean) : []);
export const reader = (r: Rig): Store => Store.open(join(r.home, "kiln.sqlite"), { clock: () => new Date(), busyTimeoutMs: 5000 });
export function status(r: Rig, id: string): string | undefined {
  if (!existsSync(join(r.home, "kiln.sqlite"))) return undefined;
  const s = reader(r);
  try { return s.getTask(id)?.status; } finally { s.close(); }
}

export const T = 20_000;
export const taskIds = (n: number): string[] => Array.from({ length: n }, (_, k) => `site#${k + 1}`);
export const open = (r: Rig, id: string): string[] => {
  const s = reader(r);
  try { return s.listEvents(id).map((e) => e.type); } finally { s.close(); }
};
export async function stopAndExpect(c: Child, signal: "SIGTERM" | "SIGINT" = "SIGTERM"): Promise<void> {
  c.proc.kill(signal);
  const end = await Promise.race([c.exit, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`no exit within 8 s of ${signal}; err: ${c.err.join("").slice(-500)}`)), 8000))]);
  assert.deepEqual(end, { code: 0, signal: null }, c.err.join("").slice(-800));
  assert.ok(/stopped project (site|proj)/.test(c.out.join("")), c.out.join(""));
}
export const wait = (what: string, cond: () => boolean, c: Child, ms = T): Promise<void> =>
  until(cond, what, ms).catch((e: unknown) => { throw new Error(`${String(e)}; err: ${c.err.join("").slice(-700)}`); });

/** The draft PR the engine opened for the task, as GitHub holds it. (The way to it through the real Finalize is `finalize-process.test.ts`, which also checks the review phase.) */
export async function withDraftPr(sc: Scenario = {}): Promise<Rig> {
  const r = await rig([1], sc);
  seedNet(r.net, [ticket(1, "Task number 1")], [{ number: 7, branch: "kiln/site-1", sha: "a".repeat(40), title: "Task number 1", draft: true, author: "kiln-app[bot]" }]);
  return r;
}
