import { readSchema } from "../contract/index.ts";
import type { BaseReader } from "../context/index.ts";
import { workerHomeFiles } from "../guardrails/index.ts";
import type { HomeFile } from "../guardrails/index.ts";

export const SCHEMA_FILE = "handoff.schema.json";
export const PLAN_SCHEMA_FILE = "plan.schema.json";
const SKILL = /^(?:\.claude\/)?skills\/([a-z][a-z0-9-]*)\/SKILL\.md$/;

/**
 * The files written into HOME (Claude) or CODEX_HOME (Codex) before every spawn: the kit's worker skills and
 * settings (#65), where the project has `.kiln/skills/<name>/SKILL.md` at base the override instead (so HOME
 * matches the brief, which is built from the same files), and the handoff schema for Codex, which reads it
 * from a path (Claude gets it inline).
 */
export async function homeFilesFor(runtime: "claude" | "codex", base: BaseReader, kitDir: string): Promise<HomeFile[]> {
  const out: HomeFile[] = [];
  for (const f of await workerHomeFiles(runtime, kitDir)) {
    const name = SKILL.exec(f.path)?.[1];
    const override = name === undefined ? undefined : await base(`.kiln/skills/${name}/SKILL.md`);
    out.push(override === undefined ? f : { path: f.path, content: override });
  }
  out.push({ path: SCHEMA_FILE, content: `${JSON.stringify(readSchema("handoff"))}\n` });
  out.push({ path: PLAN_SCHEMA_FILE, content: `${JSON.stringify(readSchema("plan"))}\n` });
  return out;
}
