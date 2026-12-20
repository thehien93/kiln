# Verification

The engine is Kiln, the program that runs coding agents on tickets in this repo; it starts `scripts/verify` and reads its exit code and `verify.json`.

`scripts/verify` runs `make -f Makefile setup-generate`, then the tiers in order and stops at the first one that fails:

| Tier | What | Where it is configured |
|---|---|---|
| V1 | `docs-lint`, secret scan, then the project's lint, typecheck and format commands | built in, plus `.kiln/checks.json` |
| V2 | architecture and dependency rules | built in from `.kiln/arch-rules.json` when it exists, plus `.kiln/checks.json` |
| V3 | unit and integration tests | `.kiln/checks.json` |
| V4 | end-to-end tests | `.kiln/checks.json` |

The exit code is the verdict (0 means every tier passed). `$KILN_EVIDENCE_DIR/verify.json` records each tier and the logs sit next to it. A failing `setup-generate` is reported as a V1 failure whose summary starts with `setup-generate failed`.

The exit code starts as failure and becomes 0 only after a passing `verify.json` has been written and read back. Each command's log keeps its first and last 32 KiB. One run per evidence folder: a second run, or a `verify.lock` left by a killed run, stops with an error.

V1 also fails when `GNUmakefile` or a `makefile` that is not the same file as `Makefile` exists (GNU make would use it instead), and while a `REPLACE-...` placeholder is left in `.kiln/project.yaml`, `AGENTS.md`, `ARCHITECTURE.md` or `docs/runbooks/*.md`.

## Configure the project's commands
Edit `.kiln/checks.json`. This file, `scripts/verify`, `Makefile` and `.kiln/` judge agents, so they are guardrail files and are changed by people, not in `package.json`.

- A tier is `{"commands": [["pnpm", "run", "lint"], ["pnpm", "run", "typecheck"]]}`: each command is an argument list, not a shell string. Use `["sh", "-c", "..."]` if you need a shell.
- A tier with no commands fails. V1 cannot be off. V2 to V4, when you really do not have them, are `{"off": "reason"}`; it is recorded as skipped, which the engine does not count as passed.
- `dependency_paths` lists directories the secret scan does not enter (match `workspace.dependency_paths` in `.kiln/project.yaml`).
- `env_passthrough` lists extra environment variable names the commands may see. The commands get an explicit small environment, not a copy of yours.

## Architecture rules (V2)
`.kiln/arch-rules.json` lists forbidden import edges (`from` glob, `forbid` glob). `scripts/verify` checks them first in V2 and fails on any import that breaks one; with that file, a V2 with no commands passes on the rules alone. It reads source text only. Format, matching and limits: `kit/lint-scaffolds/README.md` in the Kiln repo (examples `arch-rules.ts.json` and `arch-rules.php.json`).

## Makefile
Always use `make -f Makefile ...`. Do not `include` a file from outside the guardrail paths in the Makefile: the Makefile is trusted because the engine reads it from the base branch, and an included file would not be. Each of `INSTALL_CMD`, `GENERATE_CMD`, `START_CMD`, `HEALTHCHECK_CMD`, `STOP_CMD` and `TEST_CMD` starts empty, and the matching target fails with a message until you set it. A project with nothing to generate sets `GENERATE_CMD = true`.

## docs-lint
Fails on a relative link whose file does not exist, a file under `docs/` that [index.md](../index.md) does not link, and an `AGENTS.md` over 100 lines. Anchors (`#section`) are not checked.

## Secret scan
`.kiln/lib/secret-scan.mjs` looks for a small set of high-confidence token shapes (private key blocks, AWS key ids, GitHub, GitLab, Slack, Anthropic, OpenAI, Google, Stripe, SendGrid and npm tokens, JWTs and URLs with a password). It reads UTF-16 with a BOM, reads binary files as latin1, and fails on a file over 5 MiB unless `.kiln/secret-allow.json` pins it by content hash. It never prints a secret, only the file, the line, the rule and a fingerprint.

To allow a known fake, add `{"rule", "path", "fingerprint", "reason"}` to `.kiln/secret-allow.json`. It pins one fingerprint at one path pattern. There is no inline allow comment.

Compared with gitleaks it has no entropy detection, no history scan, no decoding (base64, archives, strings split over two literals), 17 rules instead of 150 or more, no baseline, and it does not flag an AWS secret access key on its own. Keep GitHub push protection or gitleaks in CI as well.
