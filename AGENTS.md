# Kiln: guide for agents working on this repo

Kiln is a deterministic TypeScript engine that runs coding agents on tickets.

- Design spec (normative): `docs/specs/2026-11-30-kiln-design.md`. Read only the sections your issue names.
- Plan of the current week, module ownership and build order: `docs/plans/week-<n>.md` (the week is the issue's `week-<n>` label).

## Stack
- Node >= 24, ESM, TypeScript run through Node's type stripping: no build step, no enums, no parameter properties, import paths end in `.ts`.
- pnpm. Tests use `node:test` and `node:assert/strict`. Storage uses `node:sqlite`.
- Approved packages: `yaml`, `ajv`, `typescript`, `@types/node`. **Any other package needs the owner's approval first.** Stop and say so instead of adding it.

## Commands (from the repo root)
- `pnpm install --frozen-lockfile`
- `pnpm typecheck`
- `pnpm test`: fast tests, no Docker and no network
- `pnpm test:docker`: tests named `*.docker.test.ts`, which need a running Docker engine
- Run `pnpm` directly; `node --version` must be 24 or newer.
- Before heavy tests check `uptime`. Run test files one after another, never in parallel loops: an overloaded machine makes every agent's timing tests fail.

## Rules
- **Guardrails are never loosened, and review lessons are mandatory.** Read `docs/lessons/review-lessons.md` before writing code; it lists the rules (G1–G3) and every lesson earlier reviews found. A PR that breaks one is rejected. `engine/test/ratchet/` pins the guardrail lists: they only get stricter.
- Spec and code disagree: stop and report it. Do not silently pick one.
- Control flow is deterministic code. Never let an LLM decide state, risk, retry or merge.
- Run processes with an argument array (`spawn`/`execFile`), never a shell string. Pass `env` explicitly; never spread `process.env` into a child that runs an agent or repo code.
- Everything that comes out of a container, a ticket or an agent is untrusted: validate it against a schema and limit its size.
- Return new objects instead of mutating inputs. Handle every error; never swallow one.
- Files under 400 lines, functions under 50. Comments only for non-obvious constraints.
- A test must fail when the behavior it covers is broken. Never skip or weaken a test to get green.

## Docker on this machine
The owner runs other projects' containers here. Create only resources labelled `kiln.test=<unique id>` or `kiln.slot=<id>`, and remove only those, by exact name or label. Never run `docker system prune`, `docker volume prune` or anything that touches unlabelled resources.

## Git
- One issue, one branch `week-<n>/<issue>-<slug>`, one PR whose body has `Closes #<issue>` and the test output.
- Merge gate: CI green on the exact head commit, and an accept from an agent that did not write the PR. GitHub cannot enforce this on the current plan (rulesets return 403), so whoever merges checks both and uses `gh pr merge --squash --match-head-commit <sha>`.
- Two green PRs can break `main` together. If `main` changed since the branch's last CI run, merge `origin/main` into the branch and wait for CI on that commit before merging the PR.
- Never write a literal that looks like a real key or token, also not in tests and docs: build it at run time. A test scans every tracked file.
- Only the issue that owns CI may change `.github/`.
- Conventional commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
- Tests that need git create their own repo in a temp directory, with identity set by `-c user.name=... -c user.email=...`. Never change global git config.
