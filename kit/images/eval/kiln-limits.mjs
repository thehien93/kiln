// The one place of the limits on a checkout, read by kiln-defang-links.mjs (before the paid run) and by kiln-tree-walk.mjs
// (after it), so that both refuse the same heads. The environment variables exist for tests only: the engine never sets them.
// Exit code 3 of both scripts means "over a limit here" and nothing else.
export const MAX_ENTRIES = Number(process.env.KILN_WALK_MAX_ENTRIES ?? 200000);
export const MAX_BYTES = Number(process.env.KILN_WALK_MAX_BYTES ?? 2 * 1024 ** 3);
export const EXIT_OVER_LIMIT = 3;
