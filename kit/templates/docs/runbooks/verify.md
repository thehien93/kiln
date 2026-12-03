# Verification

`scripts/verify` runs `make setup-generate`, then the tiers in order and stops at the first one that fails:

| Tier | What | Where it is configured |
|---|---|---|
| V1 | `docs-lint`, secret scan, then the project's lint, typecheck and format commands | built in, plus `.kiln/checks.json` |
| V2 | architecture and dependency rules | `.kiln/checks.json` |
| V3 | unit and integration tests | `.kiln/checks.json` |
| V4 | end-to-end tests | `.kiln/checks.json` |

The exit code is the verdict (0 means every tier passed). `$KILN_EVIDENCE_DIR/verify.json` records each tier and the logs sit next to it. A failing `setup-generate` is reported as a V1 failure whose summary starts with `setup-generate failed`.

## Configure the project's commands
Edit `.kiln/checks.json`. This file, `scripts/verify`, `Makefile` and `.kiln/` judge agents, so they are guardrail files and are changed by people, not in `package.json`.

- A tier is `{"commands": [["pnpm", "run", "lint"], ["pnpm", "run", "typecheck"]]}`: each command is an argument list, not a shell string. Use `["sh", "-c", "..."]` if you need a shell.
- A tier with no commands fails. A tier you really do not have is `{"off": "reason"}`; it is recorded as skipped, which the engine does not count as passed.
- `dependency_paths` lists directories the secret scan does not enter (match `workspace.dependency_paths` in `.kiln/project.yaml`).
- `env_passthrough` lists extra environment variable names the commands may see. The commands get an explicit small environment, not a copy of yours.

## Makefile
Each of `INSTALL_CMD`, `GENERATE_CMD`, `START_CMD`, `HEALTHCHECK_CMD`, `STOP_CMD` and `TEST_CMD` starts empty, and the matching target fails with a message until you set it. A project with nothing to generate sets `GENERATE_CMD = true`.

## docs-lint
Fails on a relative link whose file does not exist, a file under `docs/` that [index.md](../index.md) does not link, and an `AGENTS.md` over 100 lines. Anchors (`#section`) are not checked.

## Secret scan
`.kiln/lib/secret-scan.mjs` looks for a small set of high-confidence token shapes (private key blocks, AWS, GitHub, GitLab, Slack, Anthropic, OpenAI, Google, Stripe and npm tokens). It never prints a secret, only the file, the line, the rule and a fingerprint.

To allow a known fake, add `{"rule", "path", "fingerprint", "reason"}` to `.kiln/secret-allow.json`. It pins one fingerprint at one path pattern. There is no inline allow comment.

Compared with gitleaks it has no entropy detection, no history scan, no decoding (base64, archives, strings split over two literals), about a dozen rules instead of 150 or more, skips binary files and files over 5 MiB, and has no baseline. Keep GitHub push protection or gitleaks in CI as well.
