export type ImportEdge = { specifier: string; line: number };
export function decodeJsString(raw: string): string;
export function cleanSpecifier(raw: string): string;
export function analyzeSource(path: string, text: string): { edges: ImportEdge[]; unchecked: string[] };
export const META_ALLOWED: ReadonlySet<string>;
export const LOADER_IDS: ReadonlySet<string>;
export const LOADER_STRINGS: ReadonlySet<string>;
export const GLOBAL_OBJECTS: ReadonlySet<string>;
