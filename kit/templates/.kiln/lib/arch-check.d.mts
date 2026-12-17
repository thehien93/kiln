export const RULES_FILE: string;
export type ArchRules = { rules: { name: string; message: string; from: RegExp; forbid: RegExp }[]; exclude: RegExp[] };
export type ArchViolation = { rule: string; file: string; line: number; specifier: string; message: string };
export function globToRegExp(glob: string): RegExp;
export function parseRules(text: string): ArchRules;
export function importsOf(path: string, text: string): { specifier: string; line: number }[];
export function checkArch(root: string, parsed: ArchRules): { violations: ArchViolation[]; scanned: number };
export function formatViolation(v: ArchViolation): string;
export function hasIndirectRequire(path: string, text: string): boolean;
