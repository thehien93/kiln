import { readFileSync } from "node:fs";
import { AgentInputError } from "./types.ts";
import type { CodexSandbox, RunInput } from "./types.ts";

export const CODEX_SANDBOXES: readonly CodexSandbox[] = ["workspace-write", "danger-full-access"];

const MAX_SCHEMA_BYTES = 64 * 1024;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,127}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * One check for every argv Kiln builds (spec 7.2): no `--dangerously-*`, no
 * `--allow-dangerously-skip-permissions`, no `--dangerously-bypass-hook-trust`, no `bypassPermissions`.
 * Matches anywhere in a token, so a value smuggled into `--flag=value` is caught too.
 */
export function assertSafeArgv(argv: readonly string[]): void {
  for (const token of argv) {
    if (/dangerously/i.test(token) || /bypassPermissions/i.test(token)) {
      throw new AgentInputError("refusing to build a command with a permission-bypass option");
    }
  }
}

function path(name: string, value: string): string {
  if (value === "" || value.startsWith("-") || value.includes("\0")) {
    throw new AgentInputError(`${name} must be a non-empty path that does not start with '-'`);
  }
  return value;
}

function validate(input: RunInput): void {
  if (!MODEL.test(input.model)) throw new AgentInputError("model has an unexpected shape");
  if (!Number.isFinite(input.budgetUsd) || input.budgetUsd < 0.0001) {
    throw new AgentInputError("budgetUsd must be a number of at least 0.0001");
  }
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1) {
    throw new AgentInputError("timeoutMs must be a positive integer");
  }
  path("cwd", input.cwd);
  path("schemaPath", input.schemaPath);
}

function tools(flag: string, values: readonly string[] | undefined): string[] {
  if (values === undefined || values.length === 0) return [];
  for (const v of values) {
    if (v.replace(/\([^)]*\)/g, "").includes(",")) throw new AgentInputError(`${flag} entries must not contain a comma outside parentheses`);
  }
  // `--flag=value` as one token: these options are variadic and would swallow later arguments otherwise.
  return [`${flag}=${values.join(",")}`];
}

function inlineSchema(schemaPath: string, read: (p: string) => string): string {
  const text = read(schemaPath);
  if (Buffer.byteLength(text) > MAX_SCHEMA_BYTES) throw new AgentInputError("schema file is too large");
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    throw new AgentInputError("schema file is not valid JSON");
  }
}

/** Flags checked against `claude --help` of 2.1.336 (spike: identical on 2.1.332 and 2.1.335). The prompt is not in argv. */
export function buildClaudeArgv(
  input: RunInput,
  binary = "claude",
  read: (p: string) => string = (p) => readFileSync(p, "utf8"),
): string[] {
  validate(input);
  if (input.sessionId !== undefined && !UUID.test(input.sessionId)) throw new AgentInputError("sessionId must be a UUID");
  const argv = [
    binary,
    "-p",
    "--output-format",
    "stream-json",
    "--verbose", // stream-json with -p is refused without it
    "--permission-mode",
    "dontAsk",
    "--setting-sources",
    "user",
    "--strict-mcp-config",
    "--max-budget-usd",
    input.budgetUsd.toFixed(4),
    "--settings",
    path("settingsPath", input.settingsPath),
    `--json-schema=${inlineSchema(input.schemaPath, read)}`,
    "--model",
    input.model,
  ];
  if (input.sessionId !== undefined) argv.push("--session-id", input.sessionId);
  argv.push(...tools("--allowedTools", input.allowedTools), ...tools("--disallowedTools", input.disallowedTools));
  if (input.mcpConfigPath !== undefined) argv.push(`--mcp-config=${path("mcpConfigPath", input.mcpConfigPath)}`);
  if (input.appendSystemPrompt !== undefined) argv.push(`--append-system-prompt=${input.appendSystemPrompt}`);
  assertSafeArgv(argv);
  return argv;
}

/**
 * Flags checked against `codex exec --help` of 0.173.0. The trailing `-` makes Codex read the prompt from stdin
 * (with a positional prompt it would append stdin to it). No `-o`: the handoff is read from stdout (spec 10).
 */
export function buildCodexArgv(input: RunInput, sandbox: CodexSandbox, binary = "codex"): string[] {
  validate(input);
  if (!CODEX_SANDBOXES.includes(sandbox)) throw new AgentInputError("sandbox must be workspace-write or danger-full-access");
  const argv = [
    binary,
    "exec",
    "-C",
    input.cwd,
    "-s",
    sandbox,
    "--json",
    "--output-schema",
    input.schemaPath,
    "--ignore-user-config",
    "--ignore-rules",
    "-m",
    input.model,
    "-",
  ];
  assertSafeArgv(argv);
  return argv;
}
