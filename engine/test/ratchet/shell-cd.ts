/**
 * L140: finds a `cd` in shell text whose failure does not stop the script.
 * A line scan, not a shell parser. It does not see: a `cd` built at run time (`$CMD`), a `cd` in a here-document that is
 * data, an unguarded `cd` inside the argument of an outer guarded `cd` (`cd "$(cd a && pwd)"`), and whether `set -e` is
 * switched off later in the file. A `cd` that only appears in an echo or a string is flagged too, which is safe.
 */
const CD = /(^|[\s;&|(){"'`])cd\s+[^\s;&|]/g;
const SET_E = /^\s*set\s+-[A-Za-z]*e/m;

export function unguardedCds(text: string): number[] {
  if (SET_E.test(text)) return [];
  const lines = text.split("\n");
  const hits: number[] = [];
  lines.forEach((line, i) => {
    if (line.trimStart().startsWith("#")) return;
    for (const m of line.matchAll(CD)) {
      const rest = line.slice((m.index ?? 0) + m[0].length);
      const code = rest.replace(/\s#.*$/, "");
      const stop = code.indexOf(";");
      const tail = stop === -1 ? code : code.slice(0, stop);
      const continued = stop === -1 && /^\s*(\|\||&&)/.test(lines[i + 1] ?? "");
      if (!/(\|\||&&)/.test(tail) && !continued) hits.push(i + 1);
    }
  });
  return [...new Set(hits)];
}
