export const MAX_AGENTS_LINES: number;
export type DocsProblem = {
  rule: "broken-link" | "not-in-index" | "agents-too-long" | "missing-file" | "not-regular-file";
  path: string;
  message: string;
};
export function extractLinks(markdown: string): string[];
export function lintDocs(root: string): DocsProblem[];
