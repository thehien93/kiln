/**
 * Files an agent CLI loads on its own (spec 7.3), at every depth. The one list that the intake gate, the
 * pre-spawn restore scan (7.4 rule 2e), the settings deny rules and `kit/guardrail-paths` all use.
 *
 * Pinned against the spike's inventory (docs/spikes/2026-12-container.md, section 6): `CLAUDE*.md` covers
 * `CLAUDE.local.md`, `AGENTS*.md` covers `AGENTS.override.md` (which hides `AGENTS.md` in its directory for
 * Codex), and `**` + `/` matches zero or more directories, so nested files match. Matching is case-insensitive.
 * Not expressible as a glob: a file pulled in by `@path` from a CLAUDE.md (see imports.ts).
 */
export const AGENT_INSTRUCTION_GLOBS: readonly string[] = Object.freeze([
  "**/AGENTS*.md",
  "**/CLAUDE*.md",
  "**/.claude/**",
  "**/.codex/**",
  "**/.agents/**",
  "**/.mcp.json",
]);
