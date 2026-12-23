# What the runner image does not pin

- npm tools (Claude CLI, Codex, pnpm): pinned. `npm/package-lock.json` holds the version and sha512 integrity of every package, and `npm ci` fails when a tarball differs.
- Base image `node:24-bookworm-slim`: pinned by index digest.
- Debian packages `git`, `ca-certificates`, `procps`: **not pinned**, they are the versions of bookworm on the day of the build. `make` is pinned (4.3-4.1).
- The packages of the base image itself are those of the pinned digest.
