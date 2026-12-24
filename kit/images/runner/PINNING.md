# What the runner image does not pin

- npm tools (Claude CLI, Codex, pnpm): pinned. `npm/package-lock.json` holds the version and sha512 integrity of every package, and `npm ci` fails when a tarball differs.
- Base image `node:24-bookworm-slim`: pinned by index digest.
- Debian packages `git`, `ca-certificates`, `procps`: **not pinned**, they are the versions of bookworm on the day of the build. `make` is pinned (4.3-4.1).
- The packages of the base image itself are those of the pinned digest.

## What runs at build time
`npm ci --ignore-scripts` runs no install script of any package. Then `npm rebuild @anthropic-ai/claude-code` runs the scripts of that one package, the only one of the lockfile with `hasInstallScript`: its `postinstall` (`install.cjs`) links the native binary from the locked platform package (`@anthropic-ai/claude-code-linux-*`) into place; without it `claude` stops with "native binary not installed". The script has no download code. `@openai/codex` and `pnpm` need no script (checked: `codex --version` and `pnpm --version` work after `--ignore-scripts`). `engine/test/images/lockfiles.test.ts` pins this list: a new package with an install script turns it red.
