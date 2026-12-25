import { readFile } from "node:fs/promises";
import { ContractError } from "../contract/errors.ts";
import { AGENT_INSTRUCTION_GLOBS } from "./constants.ts";
import { compileGlobSet } from "./match.ts";

/** Kiln's own `kit/` directory. A caller that keeps the kit elsewhere passes its own. */
export const KIT_DIR: string = new URL("../../../kit/", import.meta.url).pathname;

const MAX_KIT_FILE_BYTES = 64 * 1024;

async function readKitText(kitDir: string, name: string): Promise<string> {
  const text = await readFile(`${kitDir.replace(/\/+$/, "")}/${name}`, "utf8");
  if (text.length > MAX_KIT_FILE_BYTES) throw new ContractError("too_large", [{ path: name, message: "file is too large" }]);
  return text;
}

/** The globs of a list file: one per line, trimmed, blank lines and `#` comments dropped. The one parser for `kit/guardrail-paths` and `.kiln/guardrail-paths`. */
export function dataLines(text: string): string[] {
  return text.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
}

/**
 * `kit/guardrail-paths`: one glob per line. Fails when a glob is invalid or when an AGENT_INSTRUCTION_GLOBS entry
 * is missing, so the file can never drift away from the shared constant.
 */
export async function loadGuardrailPaths(kitDir: string = KIT_DIR): Promise<readonly string[]> {
  const globs = dataLines(await readKitText(kitDir, "guardrail-paths"));
  compileGlobSet(globs);
  const missing = AGENT_INSTRUCTION_GLOBS.filter((g) => !globs.includes(g));
  if (missing.length > 0) {
    throw new ContractError("schema_invalid", [{ path: "kit/guardrail-paths", message: `missing AGENT_INSTRUCTION_GLOBS: ${missing.join(", ")}` }]);
  }
  return Object.freeze([...new Set(globs)]);
}

/** `kit/manifest-fields`: `[file]` sections, one top-level field name per line. */
export async function loadManifestFields(kitDir: string = KIT_DIR): Promise<Readonly<Record<string, readonly string[]>>> {
  const out: Record<string, string[]> = {};
  let section: string[] | undefined;
  for (const line of dataLines(await readKitText(kitDir, "manifest-fields"))) {
    const head = /^\[([^\]\/]+)\]$/.exec(line);
    if (head !== null) {
      const name = head[1] as string;
      if (Object.hasOwn(out, name)) throw new ContractError("schema_invalid", [{ path: "kit/manifest-fields", message: `duplicate section ${name}` }]);
      section = out[name] = [];
    } else if (section === undefined || !/^[A-Za-z_$][\w$.-]*$/.test(line)) {
      throw new ContractError("schema_invalid", [{ path: "kit/manifest-fields", message: `bad line: ${line.slice(0, 80)}` }]);
    } else {
      section.push(line);
    }
  }
  return Object.freeze(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, Object.freeze(v)])));
}
