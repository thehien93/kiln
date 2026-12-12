import { commandArgv } from "../verify/index.ts";

/** Base tools of a worker run. The project's own commands are added by `allowedTools`. */
const BASE = ["Read", "Glob", "Grep", "Edit", "Write", "Bash(git status:*)", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git ls-files:*)"];

/** Parentheses must close in order: `Bash(x` or `Bash(x))` would change what the permission rule means. */
export function balanced(entry: string): boolean {
  let depth = 0;
  for (const ch of entry) {
    if (ch === "(") depth++;
    else if (ch === ")" && --depth < 0) return false;
  }
  return depth === 0;
}

function bashRule(command: string, what: string): string {
  const argv = commandArgv(command, what);
  const text = argv.join(" ");
  if (/[()*:]/.test(text)) throw new Error(`${what} has a character that is special in a permission rule: ${JSON.stringify(text.slice(0, 80))}`);
  return `Bash(${text}:*)`;
}

/**
 * The `--allowedTools` list (without `commands`, for a plan run: the base tools only): the base tools, plus one `Bash(<command>:*)` rule for `commands.verify` and
 * for `commands.setup` when the project has one (spec 7.2: without them a Claude worker cannot run the tests).
 * Commands are checked by `commandArgv` first (single words, no shell syntax). Every entry must have
 * balanced parentheses, otherwise the whole list is refused.
 */
export function allowedTools(commands?: { verify: string; setup?: string }): string[] {
  const list = commands === undefined ? [...BASE] : [...BASE, bashRule(commands.verify, "commands.verify")];
  if (commands?.setup !== undefined) list.push(bashRule(commands.setup, "commands.setup"));
  for (const entry of list) {
    if (!balanced(entry)) throw new Error(`allowedTools entry has unbalanced parentheses: ${JSON.stringify(entry.slice(0, 80))}`);
  }
  return [...new Set(list)];
}
