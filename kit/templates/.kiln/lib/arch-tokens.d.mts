export const REGEX_AFTER_KEYWORD: ReadonlySet<string>;
export type Token = { t: string; v: string; line: number; q?: string; esc?: boolean };
export function tokenize(text: string): { tokens: Token[]; comments: { body: string; line: number }[]; problems: string[] };
