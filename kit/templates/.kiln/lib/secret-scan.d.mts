export const MAX_FILE_BYTES: number;
export const ALLOW_FILE: string;
/** Pseudo rule for a file over MAX_FILE_BYTES; it can be allowed like a secret (fingerprint = content hash). */
export const FILE_RULE: "file-too-large";
export const RULES: readonly string[];

/** Never contains the matched text. `fingerprint` is the first 16 hex characters of its sha256. `line` is relative to the scanned text. */
export type Finding = { rule: string; path: string; line: number; fingerprint: string };
export type AllowEntry = { rule: string; fingerprint: string; pathRe: RegExp };

export function fingerprint(match: string): string;
/** Throws Error on anything that is not exactly { allow: [{ rule, path, fingerprint, reason }] }. */
export function parseAllow(text: string): AllowEntry[];
/** For a diff: pass the added lines of one file and that file's path. */
export function scanText(text: string, options?: { path?: string; allow?: readonly AllowEntry[] }): Finding[];
export function scanTree(
  root: string,
  options?: { allow?: readonly AllowEntry[]; skip?: readonly string[] },
): { findings: Finding[]; scanned: number };
/** Replace parts of a path that match a rule with [redacted:<rule>]. */
export function redactPath(path: string): string;
export function formatFinding(finding: Finding): string;
