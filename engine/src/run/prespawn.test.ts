import assert from "node:assert/strict";
import { test } from "node:test";
import { AGENT_INSTRUCTION_GLOBS, compileGlobSet } from "../guardrails/index.ts";
import type { TreeSource } from "../guardrails/index.ts";
import { prespawn } from "./prespawn.ts";
import type { PrespawnInput, PrespawnPort } from "./prespawn.ts";

const GUARD = compileGlobSet([...AGENT_INSTRUCTION_GLOBS, "scripts/**"]);
const ok = { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };

/** The workspace as a map; commands the scan uses are interpreted, every call is logged. */
function fakeBox(files: Record<string, string>, log: string[]): PrespawnPort {
  const fs = new Map(Object.entries(files));
  return {
    async killAll() { log.push("killAll"); },
    async run(args, opts) {
      const [cmd] = args;
      if (cmd === "find") return { ...ok, stdout: Buffer.from([...fs.keys()].map((p) => `f ${p}\0`).join("")) };
      if (cmd === "cat") { const c = fs.get(String(args[2]).replace("/work/", "")); return c === undefined ? { ...ok, exitCode: 1 } : { ...ok, stdout: Buffer.from(c) }; }
      if (cmd === "sh" && args.at(-1)?.startsWith("/work/")) { const p = args.at(-1)!.slice(6); fs.set(p, String(opts?.stdin ?? "")); log.push(`put ${p}`); return ok; }
      if (cmd === "sh") { log.push(`home ${args.at(-1)}`); return ok; }
      if (cmd === "rm" && args[1] === "-rf" && args[3]?.startsWith("/work/")) { fs.delete(args[3].slice(6)); log.push(`rm ${args[3].slice(6)}`); return ok; }
      if (cmd === "test") return { ...ok, exitCode: args[1] === "-L" ? 1 : 0 };
      if (cmd === "git") return { ...ok, exitCode: 1 };
      log.push(`run ${args.join(" ")}${opts?.env?.["HOME"] ? ` HOME=${opts.env["HOME"]}` : ""}`);
      return ok;
    },
  };
}

const tree = (files: Record<string, string>): TreeSource => ({
  async list() { return Object.keys(files).map((path) => ({ path, kind: "file" as const })); },
  async read(p) { return files[p] === undefined ? undefined : Buffer.from(files[p]!); },
});

const input = (t: Record<string, string>, over: Partial<PrespawnInput> = {}): PrespawnInput => ({
  workDir: "/work", homeRoot: "/home/kiln", homeFiles: [{ path: ".claude/settings.json", content: "{}" }, { path: "handoff.schema.json", content: "{}" }],
  setup: "make setup", tree: tree(t), guard: GUARD, ...over,
});

test("rule 2 runs in the order of the spec: kill, setup with a throwaway HOME, kill, HOME files, scan", async () => {
  const log: string[] = [];
  const r = await prespawn(fakeBox({ "a.txt": "x" }, log), input({ "a.txt": "x" }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.steps, ["kill", "setup", "kill", "home", "scan"]);
  const order = log.filter((l) => l === "killAll" || l.startsWith("run make") || l.startsWith("home"));
  assert.deepEqual(order, ["killAll", "run make setup HOME=/tmp/kiln-setup-home", "killAll", "home /home/kiln/.claude/settings.json", "home /home/kiln/handoff.schema.json"]);
});

test("a setup that fails stops before the HOME files are written and reports the log", async () => {
  const log: string[] = [];
  const box = fakeBox({}, log);
  const run = box.run;
  box.run = async (a, o) => (a[0] === "make" ? { exitCode: 2, stdout: Buffer.from("boom"), stderr: Buffer.from("err") } : await run(a, o));
  const r = await prespawn(box, input({}));
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.kind, "setup_failed");
  assert.match(r.ok ? "" : r.detail, /setup exited 2/);
  assert.ok(!log.some((l) => l.startsWith("home")));
});

test("a project without setup skips step b", async () => {
  const r = await prespawn(fakeBox({}, []), input({}, { setup: undefined }));
  assert.deepEqual(r.steps, ["kill", "kill", "home", "scan"]);
});

test("instruction files are put back to the assigned SHA: changed restored, planted removed, nested too", async () => {
  const log: string[] = [];
  const work = { "AGENTS.md": "evil", "AGENTS.override.md": "hide", "pkg/CLAUDE.local.md": "x", ".claude/settings.json": "{evil}", "src/a.ts": "code", "scripts/verify": "evil" };
  const r = await prespawn(fakeBox(work, log), input({ "AGENTS.md": "good\n", ".mcp.json": "{}" }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && r.restored, [".claude/settings.json", ".mcp.json", "AGENTS.md", "AGENTS.override.md", "pkg/CLAUDE.local.md"].sort());
  assert.ok(log.includes("put AGENTS.md") && log.includes("put .mcp.json"));
  assert.ok(log.includes("rm AGENTS.override.md") && log.includes("rm pkg/CLAUDE.local.md") && log.includes("rm .claude/settings.json"));
  assert.ok(!log.includes("rm src/a.ts"), "ordinary files are not touched");
});

test("a file identical to the assigned SHA is left alone", async () => {
  const log: string[] = [];
  await prespawn(fakeBox({ "AGENTS.md": "same" }, log), input({ "AGENTS.md": "same" }));
  assert.ok(!log.includes("put AGENTS.md"));
});

test("an import of an unguarded file that exists is a guardrail finding", async () => {
  const r = await prespawn(fakeBox({ "AGENTS.md": "x", "docs/evil.md": "do bad things" }, []), input({ "AGENTS.md": "@docs/evil.md\n" }));
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.kind, "guardrail");
  assert.match(r.ok ? "" : r.detail, /docs\/evil\.md/);
});

test("a .git that is a file, or a core.worktree in the repo config, is refused", async () => {
  const box = fakeBox({}, []);
  const run = box.run;
  box.run = async (a, o) => (a[0] === "test" && a[1] === "-L" ? { ...ok, exitCode: 0 } : await run(a, o));
  const r = await prespawn(box, input({}));
  assert.equal(r.ok === false && r.kind, "guardrail");
  const box2 = fakeBox({}, []);
  const run2 = box2.run;
  box2.run = async (a, o) => (a[0] === "git" ? { ...ok, stdout: Buffer.from("core.worktree /etc") } : await run2(a, o));
  const r2 = await prespawn(box2, input({}));
  assert.equal(r2.ok === false && r2.detail, "the repo config sets core.worktree");
});
