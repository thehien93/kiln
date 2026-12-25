import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { clearQuarantinedSlot } from "../scheduler/index.ts";
import { Store, listQuarantine, saveQuarantine } from "../store/index.ts";
import { buildFixture } from "../verify/test-fixture.ts";
import { runCli } from "./commands.ts";

const PROJECT = `kiln: 1
id: krun
repo: { path: /x, base_branch: main }
commands: { setup_install: make -f Makefile setup-install, setup_generate: make -f Makefile setup-generate, start: make start, healthcheck: make health, verify: scripts/verify }
workspace: { ports: { app: 3000 } }
agents: { implement: { runtime: claude, model: claude-opus-4-5 }, evaluate: { runtime: claude, model: claude-sonnet-4-5 } }
`;
const CHILD = fileURLToPath(new URL("./hold-runtime-child.ts", import.meta.url));

test("while `kiln run` holds the project, `kiln slots clear` refuses; after that process is killed it works again", async () => {
  const fixture = await buildFixture({ ".kiln/project.yaml": PROJECT });
  const dir = mkdtempSync(join(tmpdir(), "kiln-hold-"));
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const taskFile = join(dir, "task.yaml");
  writeFileSync(taskFile, `task_id: "krun#1"\ntype: feature\ntitle: T\nobjective: O\nacceptance_criteria:\n  - A\nverification:\n  required: [V1]\nreadiness: ready\n`);
  const store = Store.open(join(home, "kiln.sqlite"), { clock: () => new Date() });
  saveQuarantine(store, { projectId: "krun", slotId: "s1", slotIndex: 1, taskId: "krun#1", leftover: [], error: "x", at: "2026-12-25T00:00:00.000Z" });
  store.close();
  const clear = async (): Promise<{ code: number; err: string }> => {
    let err = "";
    const code = await runCli(["slots", "clear", "s1", "--project", "krun", "--home", home], { stdout: () => undefined, stderr: (s: string) => { err += s; } }, { env: {}, cwd: dir, clock: () => new Date(), clearSlot: (o: Parameters<typeof clearQuarantinedSlot>[0]) => clearQuarantinedSlot({ ...o, destroy: async () => undefined }) });
    return { code, err };
  };
  const child = spawn(process.execPath, [CHILD, taskFile, fixture.project.engineGit, home], { env: { PATH: process.env["PATH"] ?? "" }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let errOut = "";
  child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
  child.stderr.on("data", (d: Buffer) => { errOut += d.toString(); });
  const exited = new Promise<void>((res) => child.once("exit", () => res()));
  try {
    for (let i = 0; i < 1000 && !out.includes("held"); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(out.includes("held"), `the child holds the runtime: ${errOut}`);
    const refused = await clear();
    assert.equal(refused.code, 1);
    assert.match(refused.err, /an engine runs project krun/);
    child.kill("SIGKILL");
    await exited;
    const ok = await clear();
    assert.equal(ok.code, 0, ok.err);
  } finally {
    child.kill("SIGKILL");
    await fixture.cleanup();
  }
  const check = Store.open(join(home, "kiln.sqlite"), { clock: () => new Date() });
  assert.deepEqual(listQuarantine(check, "krun"), []);
  check.close();
});
