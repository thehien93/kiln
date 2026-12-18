export const REGEX_AFTER_KEYWORD: ReadonlySet<string>;
export const SPAN_WORDS: readonly string[];
export const CONTROL_HEADS: ReadonlySet<string>;
export const SOFT_KEYWORDS: ReadonlySet<string>;
export const AMBIGUOUS_BEFORE: ReadonlySet<string>;
export type Token = { t: string; v: string; line: number; q?: string; esc?: boolean };
export type Opaque = { start: number; end: number; kind: "comment" | "string" | "regex" | "template"; line: number };
export function isLineTerminator(c: string): boolean;
export function tokenize(text: string, options?: { recover?: boolean }): { tokens: Token[]; comments: { body: string; line: number }[]; opaque: Opaque[]; problems: string[] };
