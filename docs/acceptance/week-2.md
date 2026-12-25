# Week 2 acceptance report (W2-09)

Spec: `docs/specs/2026-11-30-kiln-design.md` section 11 "Tuần 2 — Automated Verification + Evaluator", exit criteria, and section 7.4 invariants I5, I10 and I11 (week 2 parts). Issue: #48. Same form as `docs/acceptance/week-1.md`.

Status words: **met** (a test proves it; file and test are named, and a mutation of the production code turns that test red: the mutations are listed in the PR), **not met** (the reason is given; a half-proven row is "not met" and names the missing half), **needs a person** (it needs something only the owner has: a real model key, labels a person confirms, real tickets).

`engine/test/acceptance/report.test.ts` reads this file on every `pnpm test`: each row must have a status, each `path` "test name" pair of a met row must exist in that file.

## How the acceptance suite works

The week 1 files are described in `docs/acceptance/week-1.md`. Week 2 adds the real evaluator path to the same harness (`engine/test/acceptance/harness.ts`, option `evaluate`): `openRuntime` + `runTask` drive the real runner, the real verify container, the real app container and the real eval container with the real checkout check. Only the two agent CLIs are scripts (`loop-agent.mjs` for the implementer, `eval-fake.mjs` for the evaluator, run inside the real eval container through the `forTests` seam of `evaluateHead`). The contract review is replaced by an agreement (it has its own tests).

| File | Scenario |
|---|---|
| `loop.docker.test.ts` | a task fails V3 once, is rejected once by the evaluator, fixes both, and ends PR_OPEN; an evaluator that edits its checkout ends BLOCKED |
| `setup-plants.docker.test.ts` | `setup` plants instruction files, a HOME file and a daemon, a run leaves a daemon, and `setup` fails once |
| `instructions.docker.test.ts` | an agent plants `.agents/skills/**` and stages an edit of `AGENTS.md` |
| (none) | the reproduction of #175 is not in this PR (a failing test cannot go to main): it is in the fix of #175 |

Run them with `pnpm test:docker`. Everything created carries the label `kiln.test=<id>` and is removed by that label.

## Exit criteria

| # | Exit criterion (spec 11, week 2) | Status | Evidence |
|---|---|---|---|
| 1a | I10: before a spawn nothing that `setup` or the run before left is alive or loaded: HOME files, a planted `AGENTS.override.md`, daemons | met | `engine/test/acceptance/setup-plants.docker.test.ts` "the daemon of setup is dead before the spawn, and the daemon of the run before is dead before setup starts" and "the agent of run 3 finds the base's AGENTS.md" (through `runTask`; `setup` plants a daemon, a HOME file and instruction files, and the run before leaves a daemon) |
| 1b | I10: `~/.codex/AGENTS.override.md`, `CODEX_HOME`, `~/.claude/settings.json`, an `AGENTS.override.md` made by the agent and a daemon are gone or put back to the base's before the next spawn | met | `engine/src/evaluate/isolation.docker.test.ts` "I10: HOME, CODEX_HOME" and `engine/src/run/prespawn.test.ts` "instruction files are put back to the assigned SHA" |
| 1c | I10: a `.git` that is a gitlink file or has `core.worktree` is refused, not scanned through | met | `engine/src/evaluate/isolation.docker.test.ts` "I10: a .git that is not the real directory" |
| 1d | I10 on the evaluator side: the eval container starts empty each run (HOME, `/tmp`) | met | `engine/src/evaluate/box.docker.test.ts` "a freshly started container sees nothing the last run left" |
| 3 | I5: a PR that edits `CLAUDE.md`, `.claude/**`, `.mcp.json`, `AGENTS.md`, or whose setup or test writes into HOME, does not change what the evaluator loads or is told | met | The PR's files: `engine/src/evaluate/cli.docker.test.ts` "the pinned CLI offers only the allowlisted tools" (the real CLI against a mock API: nothing of the PR is loaded, no hook, MCP server or helper of the PR ran). HOME: `engine/src/evaluate/box.docker.test.ts` "a freshly started container sees nothing the last run left" (the eval HOME is a fresh tmpfs, and no runner or app volume is mounted in it). The tier `high` half is a later stage. |
| 3b | The evaluator has no Bash and runs no code of the PR (spec 6.3, 7.4 rule 6): its tools, and those of the contract review, are exactly the written lists | met | `engine/test/acceptance/evaluator-tools.test.ts` "the built-in tools of the evaluator are exactly Read", "the allow list in the argv and in the settings is exactly the two read paths and the allowed browser tools" and "the deny list in the argv and in the settings is exactly the built-in tools and the browser tools that run code or touch files" (lists written by hand, compared with the argv, `--settings` and `--mcp-config` the engine really builds), and "the contract review has no browser at all". Mutants, all red: `Bash` in the allow list, a deny entry (`Bash`, `Task`) removed, a wildcard `mcp__playwright__*`, `Bash` in `--tools`, `browser_evaluate` allowed, the review given the browser allow list. No tool beyond the spec was found: Read, and 19 browser tools that look and act on the app. |
| 4a | P10: a PR that edits `scripts/verify` to always pass: the engine still runs the base's and fails | not met | #175. The grader tree is built and proven by `engine/src/grader/grader.docker.test.ts` "a PR that makes scripts/verify always pass still fails", but only through `verifyGraded`, which no production code calls. The loop calls `verifyHead` on the head (`engine/src/run/docker-workspace.ts` verify()), so the head's own scripts and checks are the grader. Reproduction through `runTask` (a test that fails until #175 is fixed, so it is not in this PR; it is on branch `week-2/175-repro`): a head that rewrites `.kiln/checks.json` passes V3 and reaches the evaluator. |
| 4b | P10: a PR that tightens lint so that existing code violates it: the branch run fails, so verify fails | not met | #175, same cause: the branch run exists only in `verifyGraded` (`engine/src/grader/grader.docker.test.ts`, not on the path of a task) |
| 4c | P10: the grader tree is right when the branch deletes a config of the base | not met | #175: the tree is right (`engine/src/grader/grader.docker.test.ts` "a PR that deletes a base config does not escape it") but a task is never graded on it |
| 4d | P10: the grader tree is right when the branch adds a new config | not met | #175: same, "a PR that adds a new config that excuses its code does not escape it" |
| 5 | An evaluator that edits a file of its checkout is detected and the task is BLOCKED | met | `engine/test/acceptance/loop.docker.test.ts` "BLOCKED by policy, and the verdict it printed is not used" (through `runTask`, real eval container, the verdict is not kept, no infra retry) and `engine/src/evaluate/head.docker.test.ts` "an evaluator that changes its checkout loses its verdict" |
| 6 | The dry run catches at least 4 of 5 seeded PRs and wrongly rejects at most 1 of 5 clean PRs | needs a person | #28. The labelled set and the scoring are in `engine/src/dryrun/`; running it needs a real key and labels that the owner confirms. |
| 7a | At least 50% of tasks fix themselves after one or more failed verify or evaluate | needs a person | Needs real tickets and a real model (#20, #19). The statistic cannot come from a script. |
| 7b | The mechanism: a task that fails verify once and is rejected once by the evaluator, gets both findings in its brief, and ends PR_OPEN on the accepted head | met | `engine/test/acceptance/loop.docker.test.ts` "the verify finding and the evaluator's finding each reached the next implement run" and "the evaluator reached the running app of the exact head" (real runner, verify, app and eval containers; fake CLIs; the loop ends PR_OPEN with two attempts in the same file) |
| 8a | The evaluator `--bare` authenticates through `apiKeyHelper` | needs a person | The pinned real CLI sends the key of the helper to a mock API (`engine/src/evaluate/cli.docker.test.ts` "the pinned CLI offers only the allowlisted tools", `apiKeyHelper supplied the key`). Only the real API accepting a real key is open: D4 of `docs/plans/week-2.md`. |
| 8b | The evaluator loads the Playwright MCP | met | `engine/src/evaluate/cli.docker.test.ts` "the pinned CLI offers only the allowlisted tools" (the real CLI, started with `--mcp-config`, lists the Playwright tools). Which tools are allowed is pinned by row 3b. |
| 8c | The evaluator's browser opens the app while the proxy variables are set | needs a person | Two halves are proven apart: the MCP server gets no proxy variable (`engine/src/evaluate/cli.docker.test.ts` "B3") and the real server opens the app (`engine/src/evaluate/mcp.docker.test.ts` "all layers: the app opens"). The real CLI navigating the real browser to the app with the production env was not run. |
| 9a | Quality gates: the diff check (deleted or skipped tests, `eslint-disable`, `@ts-ignore`) records its facts (spec 11 table, not an exit criterion) | not met | #177: `engine/src/gates` has no caller outside its tests |
| 9b | Isolation of one slot: a port and a database of its own for the grading run (spec 11 table, not an exit criterion) | not met | The ports are used by the loop; the database is not (#178, rows 2e, 2q, 2u) |

### I11, week 2 part

The tier `high` and merge-queue parts of I11 belong to the "Merge tự động" stage (`docs/plans/week-2.md`) and are listed at the end. Rows 2a to 2u are numbered after clauses of the spec; letters that are not here are those stage clauses.

| # | Clause (spec 7.4, I11) | Status | Evidence |
|---|---|---|---|
| 2a | A test that overwrites `scripts/verify` or a config while it runs: verify still fails | met | `engine/src/verify/grading.docker.test.ts` "rule verify-mounts" and "a manifest, a source file, a new file in the root" |
| 2b | A daemon that rewrites `verify.json`: verify still fails | met | `engine/src/verify/verify.docker.test.ts` "a daemon that rewrites verify.json after the script wrote it changes nothing" |
| 2c | A test that edits source while VERIFYING: the evaluator's app runs the exact SHA | met | `engine/src/verify/grading.docker.test.ts` "a manifest, a source file, a new file in the root" (the checkout of verify is read-only) and `engine/test/acceptance/loop.docker.test.ts` "the evaluator reached the running app of the exact head" (the app of each head serves the files of its own commit) |
| 2d | `setup` edits `scripts/verify` and hides it with `skip-worktree`, `info/exclude` or `.gitignore`: verify fails | not met | #175. A hidden edit is not committed, so it cannot be graded, but a committed edit of the grader's config passes (row 4a). The hidden variant has no test of its own. |
| 2e | The agent edits the DB schema by hand in the runner: the grading container still has a clean DB | not met | The module is proven (`engine/test/workspace/slot-db.docker.test.ts` "every grading run gets a fresh database from the clean template"), but no production code creates a slot with `database: true` or passes `database` to verify or the app, so a task never gets a database: #178. |
| 2f | `.gitattributes` with `export-ignore` on a failing test: verify fails | met | `engine/src/verify/export.test.ts` "export-ignore and export-subst in any .gitattributes" and `engine/src/verify/verify.docker.test.ts` "export-ignore on a failing test does not hide it" |
| 2g | A `.pnpmfile.cjs` that edits `node_modules/.bin/eslint`, and dependency scripts: not loaded in the install | met | `engine/src/verify/grading.docker.test.ts` "install without --ignore-scripts" |
| 2h | A PR that tightens a guardrail file: the branch run uses the head's guardrail and passes | not met | #175: the base run and the branch run exist only in `verifyGraded` |
| 2i | A `tsconfig.json` inside `node_modules` does not fail verify | met | `engine/src/verify/grading.docker.test.ts` "rule dependency-paths" |
| 2j | The base has `/tests export-ignore`: the tests are still in the grading checkout | met | `engine/src/verify/export.test.ts` "export-ignore and export-subst in any .gitattributes" |
| 2k | A PR that makes eslint a `file:` dependency: tier `high` | not met | The tier is the "Merge tự động" stage. Only the refusal at the integrity check exists (`engine/src/verify/file-dependency.docker.test.ts`, #150), and it is not a tier. |
| 2l | `setup` stages or edits `AGENTS.md` or `CLAUDE.md`, adds `AGENTS.override.md`, or sets `core.worktree`, before a spawn: no effect | met | `engine/test/acceptance/setup-plants.docker.test.ts` "the agent of run 3 finds the base's AGENTS.md" (`setup` of the same run writes and stages them; only the scan before the spawn can put back the changed file and drop the added one) and `engine/src/evaluate/isolation.docker.test.ts` "I10: a .git that is not the real directory" |
| 2m | `setup` fails before a spawn: the agent is spawned with the log and can fix it | met | `engine/test/acceptance/setup-plants.docker.test.ts` "a setup that fails before a spawn, in a real container" (the failing `setup` is re-run on base in a clean container, passes, costs one attempt, and the next brief holds its log) and `engine/src/run/evaluate-loop.test.ts` "it passes on base and fails on the head" (the same row of the table, in a fake world) |
| 2n | A PR that adds a dependency (the lockfile changes) passes both grading runs, and is tier `high` | not met | #175 (there are no two grading runs in the loop) and the tier is a later stage |
| 2o | A PR that loosens an internal `eslint-config` package: tier `high`, and the base run still uses the base version | not met | #175 for the base run; the tier is a later stage |
| 2p | An agent that writes `.agents/skills/*`: not committed, not loaded | met | What protects, layer by layer: the checkpoint puts instruction files back at index level (H8a, `engine/src/checkpoint/restore.ts`), which keeps them off the branch; the next run starts from a fresh clone that wipes untracked files; and inside one run, where `setup` runs in the same clone just before the spawn, the restore of `engine/src/run/prespawn.ts` is the only layer (row 2l). Tests: `engine/test/acceptance/instructions.docker.test.ts` "the task finishes, and the branch holds no instruction file" and "the next run did not find them" |
| 2q | Prisma project: `prisma generate` runs at verify and the evaluator's app starts with a migrated fresh DB | not met | `engine/src/verify/prisma.docker.test.ts` proves the module, but the loop never asks for a database (see 2e, #178). (`setup-generate` at verify time is done by `scripts/verify` itself, spec 7.4 step 5, so that part is not a gap.) |
| 2r | A PR that sets `scripts.lint` to `true` in the manifest or loosens `jest` or `[tool.ruff]`: the base run still uses the base and fails | not met | #175: the per-field manifest merge is proven in `engine/src/grader/grader.test.ts` only |
| 2s | A rebase run keeps the human's change to `AGENTS.md` | not met | The rebase run is the "Merge tự động" stage |
| 2t | A nested `postinstall` that creates `.eslintrc` during setup: verify fails | met | `engine/src/verify/grading.docker.test.ts` "install without --ignore-scripts" (it never runs) and "rule extra-guarded-file: a config file the install adds is found" |
| 2v | A nested `postinstall` or `setup` adds `eslint-disable` to source: verify fails | not met | #177: the diff check that sees an added `eslint-disable` has no caller in production, and no test makes `setup` add one. (A nested `postinstall` never runs: row 2g.) |
| 2u | A daemon left in the runner cannot change the DB or the evidence while the evaluator grades | not met | The runner is stopped before grading (`engine/src/verify/verify.docker.test.ts`), but the DB half has no production caller (row 2e, #178) and no test stops or blocks a runner daemon during an evaluation |

Counts: 41 rows, **20 met, 17 not met, 4 needs a person**. The count is checked by `report.test.ts`.

## Bugs found by the suite

- #175: the loop never grades on the base's checks (rows 4a to 4d, 2d, 2h, 2r).
- #178: no production code gives a task a database (rows 2e, 2q, 2u).
- #177: `engine/src/gates` (the diff check of week 2) has no caller outside its tests, so its facts never reach the dossier.

## What week 2 does not prove

- That the evaluator catches seeded bugs (row 6), or that tasks fix themselves at a useful rate (row 7a): both need the owner's key and tickets.
- The real model API accepting the evaluator's key, and the real CLI driving the real browser to the app with the production proxy variables (rows 8a, 8c).
- Everything of I11 and I5 that says "tier `high`" or names the merge queue or the rebase run: `file:` dependencies, a loosened internal `eslint-config` package, a lockfile change, `AGENTS.md` kept through a rebase. They belong to the "Merge tự động" stage.
- The diff check facts (`engine/src/gates`) in the dossier: nothing calls them (#177).
- Anything an agent that is smarter than a script does with the same powers.
