export const MAX_FILE_BYTES: number;
export const ALLOW_FILE: string;
export const RULES: readonly string[];

/** Never contains the matched text. `fingerprint` is the first 16 hex characters of its sha256. */
export type Finding = { rule: string; path: string; line: number; fingerprint: string };
export type AllowEntry = { rule: string; fingerprint: string; pathRe: RegExp };
export type SkippedFile = { path: string; reason: string };

export function fingerprint(match: string): string;
/** Throws Error on anything that is not exactly { allow: [{ rule, path, fingerprint, reason }] }. */
export function parseAllow(text: string): AllowEntry[];
export function scanText(text: string, options?: { path?: string; allow?: readonly AllowEntry[] }): Finding[];
export function scanTree(
  root: string,
  options?: { allow?: readonly AllowEntry[]; skip?: readonly string[] },
): { findings: Finding[]; skipped: SkippedFile[]; scanned: number };
export function formatFinding(finding: Finding): string;
