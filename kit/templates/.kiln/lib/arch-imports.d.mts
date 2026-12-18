export type ImportEdge = { specifier: string; line: number };
export function decodeJsString(raw: string): string;
export function cleanSpecifier(raw: string): string;
export function analyzeSource(path: string, text: string): { edges: ImportEdge[]; unchecked: string[] };
