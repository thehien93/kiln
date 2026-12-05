import { DossierError } from "./errors.ts";

/** Evidence names starting like this belong to storeHandoff. They have their own limit and callers cannot use them. */
export const INVALID_HANDOFF_PREFIX = "invalid-handoff-";
export const TEMP_SUFFIX = ".kiln-tmp";
export const MAX_TASK_ID_LENGTH = 120;
/** Longest folder name safe-fs accepts. A task id is limited by its encoded name, which can be twice as long. */
export const MAX_SEGMENT_LENGTH = 200;
const TASK_ID = /^[a-z0-9][a-z0-9._-]*#[A-Za-z0-9._-]+(@v[0-9]+)?$/;
const PROJECT_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SEGMENT = /^[A-Za-z0-9._+-]+$/;

/**
 * Injective, lowercase-only encoding, so two different ids cannot collide even on a case-insensitive
 * file system. `+` is the escape character and never appears in a valid id: `#` is `+0`, `@` is `+1`
 * and an uppercase letter is `+` followed by its lowercase letter. `wedding#A@v2` -> `wedding+0+a+1v2`.
 */
export function encodeSegment(value: string): string {
  let out = "";
  for (const ch of value) {
    if (ch === "#") out += "+0";
    else if (ch === "@") out += "+1";
    else if (ch >= "A" && ch <= "Z") out += `+${ch.toLowerCase()}`;
    else out += ch;
  }
  return out;
}

/** Folder name of a task. Different task ids (`p#1`, `p#1@v2`, `p#A`, `p#a`) always give different names. */
export function taskDirName(taskId: string): string {
  if (taskId.length > MAX_TASK_ID_LENGTH || !TASK_ID.test(taskId)) {
    throw new DossierError("bad_name", `task id must look like <project>#<key>[@vN] and be at most ${MAX_TASK_ID_LENGTH} characters`);
  }
  const name = encodeSegment(taskId);
  if (name.length > MAX_SEGMENT_LENGTH) {
    throw new DossierError("bad_name", `task id is too long: its folder name would be ${name.length} characters, limit ${MAX_SEGMENT_LENGTH} (uppercase letters count twice)`);
  }
  return name;
}

export function checkProjectId(projectId: string): string {
  if (!PROJECT_ID.test(projectId)) throw new DossierError("bad_name", "project id must be 1-64 characters of a-z 0-9 . _ -");
  return projectId;
}

/** Folder name for the files of one run (evidence). Same collision rules as taskDirName. */
export function runDirName(runId: string): string {
  if (!RUN_ID.test(runId)) throw new DossierError("bad_name", "run id must be 1-64 characters of A-Z a-z 0-9 . _ -");
  return `run-${encodeSegment(runId)}`;
}

/** A single path component the engine builds or accepts: never empty, `.`, `..` or containing a separator. */
export function checkSegment(segment: string): string {
  if (segment.length > MAX_SEGMENT_LENGTH || !SEGMENT.test(segment) || segment === "." || segment === "..") {
    throw new DossierError("bad_name", `not a safe file name: ${JSON.stringify(segment.slice(0, 80))}`);
  }
  return segment;
}

const OS_NOISE_NAMES = new Set([".DS_Store", ".localized", "Icon\r"]);

/**
 * Files the OS or Finder creates in a folder the owner merely opened. Callers pass only REGULAR files here:
 * a symlink or directory with one of these names is still foreign and must stay visible.
 */
export function isOsNoiseName(name: string): boolean {
  return OS_NOISE_NAMES.has(name) || name.startsWith("._");
}

/** A caller-chosen evidence file name. Hidden names are refused: they are reserved for temp files. */
export function checkEvidenceName(name: string): string {
  checkSegment(name);
  if (name.startsWith(INVALID_HANDOFF_PREFIX) || name.startsWith(".") || name.endsWith(TEMP_SUFFIX) || name.length > 100) {
    throw new DossierError("bad_name", `not a usable evidence file name: ${JSON.stringify(name.slice(0, 80))}`);
  }
  return name;
}
