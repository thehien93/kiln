export type LexedLine = { code: string; strings: string; comment: string };
export function familyOf(path: string): "c" | "php" | "hash" | undefined;
export function lexLines(text: string, family: "c" | "php" | "hash"): LexedLine[];
