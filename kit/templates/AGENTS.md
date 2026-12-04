# AGENTS.md

Table of contents for agents working in this repo. Keep it under 100 lines: put detail in `docs/`.

## What this project is
REPLACE-ME: one paragraph on what the product does and who uses it

## Where things are
- Architecture and dependency rules: [ARCHITECTURE.md](ARCHITECTURE.md)
- Documentation index: [docs/index.md](docs/index.md)
- How to run the tests: [docs/runbooks/testing.md](docs/runbooks/testing.md)
- How verification is configured: [docs/runbooks/verify.md](docs/runbooks/verify.md)

## Commands
- `make setup`: install dependencies, then generate code
- `make test`: the project's unit and integration tests
- `scripts/verify`: the full check that decides whether a change is accepted

## Rules
- Run `scripts/verify` before you hand work back. Fix the cause of a failure; never skip, weaken or delete a check to get green.
- Do not edit the checking setup to make your own change pass: `scripts/verify`, `Makefile`, `.kiln/`, lint, arch and test configuration. Changes there need a human.
- Never commit secrets. Use environment variables and say which ones are needed.
- Add to `docs/` when you had to learn something that was not written down, and link it from `docs/index.md`.
