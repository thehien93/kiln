import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHostExec } from "./host-exec.ts";
import type { ExecFn, RunInput } from "./types.ts";

// Shared by the tests in this folder. Not a test file itself.

export const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
export const SCHEMA_PATH = fileURLToPath(new URL("../../../../spec/handoff.schema.json", import.meta.url));
const FAKE_CLI = fixture("fake-cli.ts");

/** Runs argv[0] ("claude" or "codex") as the fake CLI under the current node, with the env the runner passes. */
export function fakeExec(): ExecFn {
  return createHostExec({ resolve: () => [process.execPath, FAKE_CLI] });
}

export function scratch(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "kiln-agent-test-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function makeInput(cwd: string, env: Record<string, string>, over: Partial<RunInput> = {}): RunInput {
  return {
    cwd,
    brief: "implement the plan",
    stage: "implement",
    schemaPath: SCHEMA_PATH,
    model: "test-model",
    budgetUsd: 3,
    timeoutMs: 20000,
    settingsPath: "/kiln/settings.json",
    env,
    taskId: "demo#1",
    runId: "r-0001",
    stallTimeoutMs: 10000,
    ...over,
  };
}

export function readRecord(path: string): { pid: number; argv: string[]; stdin: string; envNames: string[] } {
  return JSON.parse(readFileSync(path, "utf8")) as { pid: number; argv: string[]; stdin: string; envNames: string[] };
}

let derivedDir: string | undefined;
let derivedCount = 0;

/** A fixture made from a capture by changing its lines (for example without the final line). Cleaned up at exit. */
export function derive(name: string, change: (lines: string[]) => string[]): string {
  if (derivedDir === undefined) {
    derivedDir = mkdtempSync(join(tmpdir(), "kiln-agent-derived-"));
    const dir = derivedDir;
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  }
  const lines = readFileSync(fixture(name), "utf8").split("\n").filter((l) => l !== "");
  const out = join(derivedDir, `derived-${derivedCount++}-${name}`);
  writeFileSync(out, change(lines).join("\n") + "\n");
  return out;
}
