import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { buildClaudeArgv, buildCodexArgv } from "./args.ts";
import { makeInput } from "./test-kit.ts";

// Key-free smoke test against the real CLIs: only `--version`, `--help` and one argument error that is raised
// before any network access. Nothing here can make a model call: HOME and CODEX_HOME are empty temp dirs
// (so ~/.claude and ~/.codex are never read), there is no key, and ANTHROPIC_BASE_URL points at a closed port.
// NOT verified here: authentication, a full run, and the event shapes of a real run.

export const PINNED = { claude: "2.1.335", codex: "0.173.0" } as const;

const home = mkdtempSync(join(tmpdir(), "kiln-smoke-home-"));
after(() => rmSync(home, { recursive: true, force: true }));
const env = {
  PATH: process.env.PATH ?? "",
  HOME: home,
  CODEX_HOME: home,
  ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
};

function cli(program: string, args: string[], input?: string): { ok: boolean; out: string } {
  try {
    const out = execFileSync(program, args, { env, encoding: "utf8", timeout: 30_000, input: input ?? "", stdio: ["pipe", "pipe", "pipe"] });
    return { ok: true, out };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
    if (e.code === "ENOENT") return { ok: false, out: "" };
    return { ok: true, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

const claudeVersion = cli("claude", ["--version"]);
const codexVersion = cli("codex", ["--version"]);

function flagsOf(argv: string[]): string[] {
  const out = new Set<string>();
  for (const a of argv) if (/^--?[A-Za-z]/.test(a)) out.add(a.split("=")[0] as string);
  return [...out];
}

function assertFlagsInHelp(help: string, flags: string[]): void {
  for (const flag of flags) {
    const re = new RegExp(`(^|[\\s,])${flag.replace(/[-]/g, "\\-")}([\\s,=<\\[]|$)`, "m");
    assert.match(help, re, `${flag} is not in --help`);
  }
}

const everyClaudeOption = makeInput("/work", {}, {
  sessionId: "6f1c2a9e-3b7d-4c55-9a1e-0d2f4b8a7c11",
  allowedTools: ["Read"],
  disallowedTools: ["Edit"],
  mcpConfigPath: "/m.json",
  appendSystemPrompt: "x",
});

test("claude: every flag the engine builds exists in the installed CLI", { skip: !claudeVersion.ok && "claude is not installed here (expected in CI)" }, (t) => {
  const version = claudeVersion.out.trim();
  if (!version.startsWith(PINNED.claude)) t.diagnostic(`VERSION MISMATCH: pinned Claude Code ${PINNED.claude}, installed "${version}". Flags were checked against the installed one.`);
  const help = cli("claude", ["--help"]).out;
  const argv = buildClaudeArgv(everyClaudeOption, "claude", () => "{}");
  assertFlagsInHelp(help, flagsOf(argv));
  assert.match(help, /"dontAsk"/, "dontAsk is not an offered --permission-mode");
  assert.match(help, /"stream-json"/);
  assert.match(help, /--output-format <format>/);
});

test("claude: stream-json under -p is refused without --verbose, so the engine must pass it", { skip: !claudeVersion.ok && "claude is not installed here (expected in CI)" }, () => {
  const refused = cli("claude", ["-p", "--output-format", "stream-json"], "x");
  assert.match(refused.out, /requires --verbose/);
  assert.ok(buildClaudeArgv(everyClaudeOption, "claude", () => "{}").includes("--verbose"));
});

test("codex: every flag the engine builds exists in the installed CLI, for both sandbox settings", { skip: !codexVersion.ok && "codex is not installed here (expected in CI)" }, (t) => {
  const version = codexVersion.out.trim();
  if (!version.includes(PINNED.codex)) t.diagnostic(`VERSION MISMATCH: pinned codex-cli ${PINNED.codex}, installed "${version}". Flags were checked against the installed one.`);
  const help = cli("codex", ["exec", "--help"]).out;
  for (const sandbox of ["workspace-write", "danger-full-access"] as const) {
    assertFlagsInHelp(help, flagsOf(buildCodexArgv(makeInput("/work", {}), sandbox)));
    assert.match(help, new RegExp(`possible values:.*${sandbox}`), `${sandbox} is not an offered -s value`);
  }
  assert.match(help.replace(/\s+/g, " "), /`-` is used\), instructions are read from stdin/,"a trailing - no longer means stdin");
});
