/**
 * L140, L147: a `cd` in a shell script must stop the script when it fails. This is a line rule, not a parser:
 * every line (comments aside) with `cd`, `pushd` or `popd` as a word, anywhere, also in a string or a heredoc, must
 * equal one of two exact shapes after trimming, or be an entry of the reviewed exceptions. Everything else is flagged.
 *   cd ARG || exit N
 *   NAME=$(cd ARG && pwd) || exit N
 * ARG is a plain word of [A-Za-z0-9_./-] or a double-quoted text that holds only plain characters, $NAME and ${NAME}.
 * NOT scanned: files that are not `*.sh` (Dockerfile RUN lines, workflow `run:` blocks, Makefile, `package.json` scripts,
 * `.mjs` that spawn a shell), `.sh` files outside `kit/`, `docs/spikes/` and `scripts/`, and a `cd` on a comment line.
 */
export const NOT_SEEN = "A cd that a variable or eval builds at run time is not seen, and a line that only mentions the word needs an exception.";

const ARG = String.raw`(?:[A-Za-z0-9_./-]+|"(?:[^"\\\`$]|\$[A-Za-z_]\w*|\$\{[A-Za-z_]\w*\})*")`;
const SHAPES: readonly RegExp[] = [
  new RegExp(String.raw`^cd ${ARG} \|\| exit [0-9]+$`),
  new RegExp(String.raw`^[A-Za-z_]\w*=\$\(cd ${ARG} && pwd\) \|\| exit [0-9]+$`),
];
const MENTION = /\b(cd|pushd|popd)\b/;

export type CdScan = { hits: number[]; unusedExceptions: string[] };

/** Line numbers that are not an exact shape or an exception, and exceptions that matched no line. */
export function scanCds(text: string, exceptions: readonly string[] = []): CdScan {
  const used = new Set<string>();
  const hits: number[] = [];
  text.split("\n").forEach((raw, i) => {
    const line = raw.trim();
    if (line.startsWith("#") || !MENTION.test(line)) return;
    if (exceptions.includes(line)) used.add(line);
    else if (!SHAPES.some((s) => s.test(line))) hits.push(i + 1);
  });
  return { hits, unusedExceptions: exceptions.filter((e) => !used.has(e)) };
}
