# What the verify image does not pin

- npm tool (pnpm): pinned. `npm/package-lock.json` holds the version and sha512 integrity, and `npm ci` fails when a tarball differs.
- Base image `node:24-bookworm-slim`: pinned by index digest.
- Debian packages `make`, `ca-certificates`, `procps`: **not pinned**, they are the versions of bookworm on the day of the build.

## What runs at build time
`npm ci --ignore-scripts`: no install script runs. The lockfile has no package with `hasInstallScript` (a test pins that list as empty).
