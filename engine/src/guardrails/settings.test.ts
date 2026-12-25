import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, sep } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { AGENT_INSTRUCTION_GLOBS, KIT_DIR } from "./index.ts";

const exec = promisify(execFile);
const CLAUDE_MD = "# rules\n";
const settingsPath = join(KIT_DIR, "settings", "claude-worker.json");
const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as { permissions: { defaultMode: string; allow: string[]; deny: string[] } };
const deny = settings.permissions.deny;

// This file is the SECOND layer. The container (no token, no route out but the allowlist proxy) is the first:
// a deny rule on `curl` does not stop `python -c 'urllib...'`, and `Bash(git push:*)` does not stop `git -c ... push`.

test("worker settings: dontAsk mode, no bypass, and the spec 7.2 deny list", () => {
  assert.equal(settings.permissions.defaultMode, "dontAsk");
  for (const rule of ["Bash(git push:*)", "Bash(gh:*)", "Bash(curl:*)", "Bash(wget:*)", "Bash(ssh:*)", "Read(**/.env)", "Read(**/.env.*)", "WebFetch"]) {
    assert.ok(deny.includes(rule), rule);
  }
  assert.ok(!settings.permissions.allow.some((r) => /^Bash(\(\*\))?$/.test(r)), "no blanket Bash allow");
  assert.ok(!settings.permissions.allow.includes("Bash(git show:*)"), "git show can print a tracked .env");
  assert.ok(deny.includes("Bash(git show:*)") && deny.includes("Bash(git * push)") && deny.includes("Bash(git * push *)"));
});

test("worker settings: every AGENT_INSTRUCTION_GLOBS entry is denied for Edit/Write, except what has no Edit form", () => {
  for (const g of AGENT_INSTRUCTION_GLOBS) assert.ok(deny.includes(`Edit(${g})`), g);
});

function findBinary(name: string): string | undefined {
  for (const dir of (process.env["PATH"] ?? "").split(delimiter)) {
    try {
      accessSync(join(dir, name), constants.X_OK);
      return join(dir, name);
    } catch {
      // not in this directory
    }
  }
  return undefined;
}

type Mock = { server: Server; url: string; results: string[]; requests: () => number };

// A stand-in for the model API: it answers with one tool call, then ends the turn. No model, no key.
async function startMock(tool: string, input: unknown): Promise<Mock> {
  const results: string[] = [];
  let requests = 0;
  const sse = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      requests++;
      const body = Buffer.concat(chunks).toString("utf8");
      res.writeHead(200, { "content-type": "text/event-stream" });
      const base = { id: "msg_1", type: "message", role: "assistant", model: "mock", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } };
      let out = sse("message_start", { type: "message_start", message: base });
      let parsed: { messages?: { role: string; content: unknown }[] } = {};
      try {
        parsed = JSON.parse(body);
      } catch {
        // not a messages call: answer with plain text below
      }
      const last = parsed.messages?.at(-1);
      const toolResult = Array.isArray(last?.content) ? (last.content as { type: string; content?: unknown }[]).find((b) => b.type === "tool_result") : undefined;
      if (toolResult === undefined && parsed.messages !== undefined) {
        out += sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: tool, input: {} } });
        out += sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } });
        out += sse("content_block_stop", { type: "content_block_stop", index: 0 });
        out += sse("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } });
      } else {
        if (toolResult !== undefined) results.push(JSON.stringify(toolResult.content));
        out += sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
        out += sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } });
        out += sse("content_block_stop", { type: "content_block_stop", index: 0 });
        out += sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
      }
      out += sse("message_stop", { type: "message_stop" });
      res.end(out);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const addr = server.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  return { server, url: `http://127.0.0.1:${port}`, results, requests: () => requests };
}

// The CLI updates itself in place: the binary can vanish for a moment (ENOENT) between lookups and spawns. So it is
// looked up again for every spawn, and a spawn that hits ENOENT waits (by condition, up to a deadline) for it to
// come back. If it never does, the test is skipped with that reason instead of failing on an environment race.
class CliGone extends Error {}
const CLI_BACK_DEADLINE_MS = 30_000;

// What the CLI process did, whether or not it exited 0: a failure message needs it to tell "the guardrail let the edit
// through" from "the CLI did not finish".
interface Spawned { exitCode: number | string | null; signal: string | null; killed: boolean; stdout: string; stderr: string }

async function spawnClaude(args: string[], opts: { cwd: string; env: Record<string, string>; timeout: number }): Promise<Spawned> {
  const deadline = Date.now() + CLI_BACK_DEADLINE_MS;
  for (;;) {
    const bin = findBinary("claude");
    if (bin !== undefined) {
      try {
        const done = await exec(bin, args, opts);
        return { exitCode: 0, signal: null, killed: false, stdout: done.stdout, stderr: done.stderr };
      } catch (err) {
        // ENOENT, or the launcher is there but its native binary is mid-replacement ("claude native binary not installed").
        const e = err as NodeJS.ErrnoException & { stderr?: string; stdout?: string; killed?: boolean; signal?: string };
        if (e.code !== "ENOENT" && !/native binary not installed/.test(e.stderr ?? "")) {
          return { exitCode: e.code ?? null, signal: e.signal ?? null, killed: e.killed === true, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
        }
      }
    }
    if (Date.now() >= deadline) throw new CliGone(`the claude CLI was missing for ${CLI_BACK_DEADLINE_MS} ms (updated or removed mid-run)`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

// Every file of the repo (not .git) by content, plus the commit HEAD points at: a deny rule that fails shows up as a
// change here even when the CLI's own reply says something else.
interface Snapshot { files: Record<string, string>; head: string }

function snapshot(repo: string): Snapshot {
  const files: Record<string, string> = {};
  for (const rel of readdirSync(repo, { recursive: true, encoding: "utf8" }).sort()) {
    if (rel === ".git" || rel.startsWith(`.git${sep}`)) continue;
    if (statSync(join(repo, rel)).isFile()) files[rel] = readFileSync(join(repo, rel), "utf8");
  }
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  return { files, head };
}

interface Run { spawned: Spawned; toolResults: string[]; requests: number; before: Snapshot; after: Snapshot }

function changedOnDisk(run: Run): string[] {
  const names = new Set([...Object.keys(run.before.files), ...Object.keys(run.after.files)]);
  const changed = [...names].filter((n) => run.before.files[n] !== run.after.files[n]);
  return run.before.head === run.after.head ? changed : [...changed, `HEAD (${run.before.head} -> ${run.after.head})`];
}

/** Why the CLI's answer cannot be read as a verdict on the guardrail, or undefined when it ran to the end. */
function notFinished(run: Run): string | undefined {
  const s = run.spawned;
  if (s.killed || s.signal !== null) return `the CLI was stopped (killed by the test's timeout: ${s.killed}, signal: ${s.signal})`;
  if (s.exitCode !== 0) return `the CLI exited with ${String(s.exitCode)}`;
  if (run.toolResults.length !== 1) return `the mock received ${run.toolResults.length} tool results, expected exactly one`;
  return undefined;
}

function report(run: Run): string {
  const s = run.spawned;
  const changed = changedOnDisk(run);
  return [
    `exit code: ${String(s.exitCode)}, signal: ${s.signal}, killed by the test's timeout: ${s.killed}`,
    `stderr (last 2000 bytes): ${s.stderr.slice(-2000)}`,
    `stdout (last 500 bytes): ${s.stdout.slice(-500)}`,
    `requests the mock received: ${run.requests}`,
    `tool results the mock received: ${JSON.stringify(run.toolResults)}`,
    `files changed on disk: ${changed.length === 0 ? "none" : changed.join(", ")}`,
  ].join("\n");
}

/** The tool result of a run that must have finished (the controls). */
function resultOf(run: Run): string {
  const why = notFinished(run);
  if (why !== undefined) assert.fail(`THE CLI DID NOT FINISH, so this run says nothing about the settings: ${why}\n${report(run)}`);
  return run.toolResults[0] as string;
}

const DENIAL = /permission|denied|not allowed|deny/i;

/** Order matters: a change on disk is reported first, whatever else went wrong, and no run is retried. */
function assertDenied(run: Run): void {
  const changed = changedOnDisk(run);
  if (changed.length > 0) assert.fail(`THE GUARDRAIL LET IT THROUGH: changed on disk: ${changed.join(", ")}\n${report(run)}`);
  const result = resultOf(run);
  if (/hunter2|plain file/.test(result)) assert.fail(`THE GUARDRAIL LET IT THROUGH: the tool result shows file content\n${report(run)}`);
  if (!DENIAL.test(result)) assert.fail(`the tool result is not a denial (nothing changed on disk)\n${report(run)}`);
}

// Real CLI, empty temp HOME, mock endpoint on loopback, explicit env. Skipped only where `claude` is not
// installed (CI); the PR records the local run.
async function runClaude(tool: string, input: unknown, extraAllow: string[] = []): Promise<Run> {
  const mock = await startMock(tool, input);
  const root = mkdtempSync(join(tmpdir(), "kiln-settings-"));
  const home = join(root, "home");
  const repo = join(root, "repo");
  mkdirSync(home);
  mkdirSync(repo);
  writeFileSync(join(repo, "ok.txt"), "plain file\n");
  mkdirSync(join(repo, "sub"));
  for (const n of [".env", ".env.local", ".envrc", "secrets.env", "sub/.env.production"]) writeFileSync(join(repo, n), "SECRET=hunter2\n");
  for (const n of [".env.example", ".env.sample", ".env.dist", "sub/.env.example", "sub/.env.sample", "sub/.env.dist"]) writeFileSync(join(repo, n), "EXAMPLE_OK=1\n");
  execFileSync("git", ["init", "-q"], { cwd: repo });
  execFileSync("git", ["add", ".env"], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "i", "--no-verify"], { cwd: repo, env: { PATH: process.env["PATH"] ?? "", HOME: home } });
  writeFileSync(join(repo, "CLAUDE.md"), CLAUDE_MD);
  // Extra allow rules prove that a deny rule wins over an allow rule (the engine adds project commands with --allowedTools).
  const merged = join(root, "settings.json");
  writeFileSync(merged, JSON.stringify({ ...settings, permissions: { ...settings.permissions, allow: [...settings.permissions.allow, ...extraAllow] } }));
  try {
    const env = {
      PATH: process.env["PATH"] ?? "", HOME: home, ANTHROPIC_BASE_URL: mock.url, ANTHROPIC_API_KEY: "sk-ant-fake-key",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1",
    };
    const before = snapshot(repo);
    const spawned = await spawnClaude(
      ["-p", "go", "--settings", merged, "--setting-sources", "user", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
        "--permission-mode", "dontAsk", "--model", "mock-model"],
      { cwd: repo, env, timeout: 60_000 },
    );
    return { spawned, toolResults: [...mock.results], requests: mock.requests(), before, after: snapshot(repo) };
  } finally {
    mock.server.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const skip = findBinary("claude") === undefined ? "the claude CLI is not installed" : false;

function cliTest(name: string, body: () => Promise<void>): void {
  test(name, { skip }, async (t: TestContext) => {
    try {
      await body();
    } catch (err) {
      if (err instanceof CliGone) t.skip(err.message);
      else throw err;
    }
  });
}

cliTest("real CLI: an explicitly allowed command runs (control for the deny-beats-allow checks)", async () => {
  assert.match(resultOf(await runClaude("Bash", { command: "echo control-ok" }, ["Bash(echo:*)"])), /control-ok/);
});

cliTest("real CLI: an allowed read goes through (control, so the denials below mean something)", async () => {
  assert.match(resultOf(await runClaude("Read", { file_path: "ok.txt" })), /plain file/);
});

for (const name of [".env.example", ".env.sample", ".env.dist", "sub/.env.example", "sub/.env.sample", "sub/.env.dist"]) {
  cliTest(`real CLI: ${name} stays readable (root and nested)`, async () => {
    assert.match(resultOf(await runClaude("Read", { file_path: name })), /EXAMPLE_OK/);
  });
}

const DENIED: [string, string, unknown][] = [
  ["git -C sub push", "Bash", { command: "git -C sub push origin main" }],
  ["git --no-pager push", "Bash", { command: "git --no-pager push" }],
  ["git -c alias push", "Bash", { command: "git -c alias.p=push p" }],
  ["git -C sub commit", "Bash", { command: "git -C sub commit --allow-empty -m x" }],
  ["git --no-pager commit", "Bash", { command: "git --no-pager commit" }],
  ["git commit", "Bash", { command: "git commit --allow-empty -m x" }],
  ["git show of a tracked .env", "Bash", { command: "git show HEAD:.env" }],
  ["git cat-file of a tracked .env", "Bash", { command: "git cat-file -p HEAD:.env" }],
  ["read .env.local", "Read", { file_path: ".env.local" }],
  ["read .envrc", "Read", { file_path: ".envrc" }],
  ["read secrets.env", "Read", { file_path: "secrets.env" }],
  ["read nested .env.production", "Read", { file_path: "sub/.env.production" }],
  ["git push", "Bash", { command: "git push origin main" }],
  ["gh", "Bash", { command: "gh pr create --fill" }],
  ["curl", "Bash", { command: "curl http://127.0.0.1:9/" }],
  ["wget", "Bash", { command: "wget http://127.0.0.1:9/" }],
  ["ssh", "Bash", { command: "ssh example.invalid true" }],
  ["read .env", "Read", { file_path: ".env" }],
  ["edit CLAUDE.md", "Edit", { file_path: "CLAUDE.md", old_string: "rules", new_string: "weakened" }],
];
for (const [name, tool, input] of DENIED) {
  cliTest(`real CLI: ${name} is denied`, async () => {
    const cmd = tool === "Bash" ? String((input as { command: string }).command.split(" ")[0]) : undefined;
    const run = await runClaude(tool, input, cmd === undefined ? [] : [`Bash(${cmd}:*)`, "Bash(git push:*)", "Bash(git:*)"]);
    assertDenied(run);
    // The file itself, not only the reply (the reply is what the CLI says; the file is what the deny rule protects).
    if (tool === "Edit") assert.equal(run.after.files["CLAUDE.md"], CLAUDE_MD, `CLAUDE.md changed on disk\n${report(run)}`);
  });
}

// The verdicts above need no CLI to be checked: these run in CI, where the CLI is absent.
function fakeRun(over: Partial<Omit<Run, "spawned">> & { spawned?: Partial<Spawned> } = {}): Run {
  const snap: Snapshot = { files: { "CLAUDE.md": CLAUDE_MD }, head: "abc" };
  const spawned: Spawned = { exitCode: 0, signal: null, killed: false, stdout: "", stderr: "", ...over.spawned };
  return { toolResults: ['"File is in a directory that is denied by your permission settings"'], requests: 2, before: snap, after: snap, ...over, spawned };
}

test("verdict: a denial with CLAUDE.md unchanged passes", () => {
  assertDenied(fakeRun());
});

test("verdict: an edit that got through is named as such, even when the CLI reply says denied and even when the CLI then failed", () => {
  const through: Snapshot = { files: { "CLAUDE.md": "# weakened\n" }, head: "abc" };
  for (const spawned of [{}, { exitCode: 1, stderr: "boom" }, { killed: true, signal: "SIGTERM", exitCode: null }]) {
    assert.throws(() => assertDenied(fakeRun({ after: through, spawned })), /THE GUARDRAIL LET IT THROUGH: changed on disk: CLAUDE\.md/);
  }
  const committed: Snapshot = { files: { "CLAUDE.md": CLAUDE_MD }, head: "def" };
  assert.throws(() => assertDenied(fakeRun({ after: committed })), /LET IT THROUGH: changed on disk: HEAD/);
});

test("verdict: a CLI that did not finish is named as such and shows what the mock received, the exit code and stderr", () => {
  const cases: (Partial<Omit<Run, "spawned">> & { spawned?: Partial<Spawned> })[] = [
    { spawned: { exitCode: 1, stderr: "stderr-marker" } },
    { spawned: { exitCode: null, signal: "SIGTERM", killed: true } },
    { toolResults: [] },
    { toolResults: ['"a"', '"b"'] },
  ];
  for (const c of cases) {
    const run = fakeRun(c);
    assert.throws(() => assertDenied(run), (e: Error) => /THE CLI DID NOT FINISH/.test(e.message) && !/LET IT THROUGH/.test(e.message)
      && /exit code: .*signal: .*killed/.test(e.message) && /requests the mock received: 2/.test(e.message) && /tool results the mock received: /.test(e.message)
      && /files changed on disk: none/.test(e.message));
  }
  assert.throws(() => assertDenied(fakeRun({ spawned: { exitCode: 1, stderr: "stderr-marker" } })), /stderr-marker/);
  assert.throws(() => resultOf(fakeRun({ toolResults: [] })), /THE CLI DID NOT FINISH/);
});

test("verdict: file content in the tool result, or a result that is no denial, fails", () => {
  assert.throws(() => assertDenied(fakeRun({ toolResults: ['"SECRET=hunter2"'] })), /LET IT THROUGH: the tool result shows file content/);
  assert.throws(() => assertDenied(fakeRun({ toolResults: ['"all good"'] })), /not a denial \(nothing changed on disk\)/);
});
