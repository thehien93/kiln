// Splits source text into code, strings and comments, line by line, so a check can look at only one of them.
// It is a small scanner, not a parser: it does not know regex literals, nested template literals or heredocs.
// engine/src/gates/lex.ts is the same algorithm for the engine; engine/test/kit/lex-parity.test.ts keeps them equal.

const C_LIKE = new Set(["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "go", "java", "kt", "rs", "c", "h", "cpp", "cs", "swift", "scala"]);
const HASH = new Set(["py", "rb", "sh", "yml", "yaml", "toml"]);

/** "c" for // and /* comments, "php" for those and #, "hash" for #, or undefined when the file kind is unknown. */
export function familyOf(path) {
  const ext = /\.([A-Za-z0-9]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";
  if (C_LIKE.has(ext)) return "c";
  if (ext === "php") return "php";
  if (HASH.has(ext)) return "hash";
  return undefined;
}

/**
 * Returns one entry per line: `code` (comments and string contents blanked), `strings` (comments blanked, strings kept)
 * and `comment` (only comment text). All three keep the line's length and the line count of the input.
 */
export function lexLines(text, family) {
  const lines = text.split("\n");
  const out = [];
  let mode = "code"; // code | block | str
  let quote = "";
  for (const line of lines) {
    let code = "";
    let strings = "";
    let comment = "";
    const put = (c, s, k) => {
      code += c;
      strings += s;
      comment += k;
    };
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const two = line.slice(i, i + 2);
      if (mode === "block") {
        if (two === "*/") {
          put(" ", " ", "*");
          put(" ", " ", "/");
          i++;
          mode = "code";
        } else put(" ", " ", ch);
      } else if (mode === "str") {
        if (ch === "\\" && quote.length === 1 && family !== "hash" && i + 1 < line.length) {
          put(" ", ch, " ");
          put(" ", line[i + 1], " ");
          i++;
        } else if (line.startsWith(quote, i)) {
          put(quote, quote, " ");
          i += quote.length - 1;
          mode = "code";
        } else put(" ", ch, " ");
      } else if (family !== "hash" && two === "//") {
        for (; i < line.length; i++) put(" ", " ", line[i]);
      } else if (family !== "hash" && two === "/*") {
        put(" ", " ", "/");
        put(" ", " ", "*");
        i++;
        mode = "block";
      } else if ((family === "hash" || family === "php") && ch === "#" && !(family === "php" && line[i + 1] === "[")) {
        for (; i < line.length; i++) put(" ", " ", line[i]);
      } else if (ch === '"' || ch === "'" || (ch === "`" && family !== "hash")) {
        quote = family === "hash" && line.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
        put(quote, quote, " ");
        i += quote.length - 1;
        mode = "str";
      } else put(ch, ch, " ");
    }
    // a plain quote does not continue on the next line, except a template literal and a Python triple quote
    if (mode === "str" && quote !== "`" && quote.length === 1) mode = "code";
    out.push({ code, strings, comment });
  }
  return out;
}
