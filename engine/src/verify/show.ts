/** L67: one line, quoted, and every control, line-separator and format character shown as \uXXXX so a name cannot pose as two lines or as another name. */
export function show(p: string | undefined, max = 100): string {
  if (p === undefined) return "<name that is not UTF-8>";
  // eslint-disable-next-line no-control-regex
  return JSON.stringify(p.slice(0, max)).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** `show`, and the escaped text is cut at `cap` characters (the escapes can be six times as long as the name): for lines that have a budget. */
export function showCapped(p: string, chars: number, cap: number): string {
  const s = show(p, chars);
  return s.length <= cap ? s : `${s.slice(0, cap - 1)}\u2026`;
}
