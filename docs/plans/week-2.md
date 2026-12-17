# Week 2 plan: automated verification and an independent evaluator

Goal (spec §11, week 2): the agent fixes its own failures, and an independent check confirms the result without a person reading the code. Grading uses the base branch's grader (P10) in a clean container. A different model checks the running app against each acceptance criterion.

Starting point: everything in the week 1 code is merged (`docs/plans/week-1.md`, `docs/acceptance/week-1.md`). `verifyHead` (W1-17) already exports the head, installs it, runs it and reads the evidence in disposable containers. It does not yet do the grader tree, the read-only guardrail mounts, the integrity check or a fresh DB.

Not in week 2: tracker, scheduler, full state machine, multi-slot, Draft PR, risk tiers, merge queue. A spec §7.4 clause that says "tier `high`" or "merge queue" belongs to the "Merge tự động" stage. It is not tested this week.

## Modules and owners
Each module or file belongs to one issue. Other issues use its exported functions and do not edit it. A week 1 module may gain a **new file** from the issue listed here. Existing files change only where this table says so.

| # | Issue | Module | Content | Spec | Needs |
|---|---|---|---|---|---|
| W2-01 | #21 | `engine/src/grader/` (new) | Builds the grader tree in `engine.git`: guardrail paths from base, guardrail files missing at base deleted, `package.json`/`composer.json`/`pnpm-workspace.yaml` merged per field from `kit/manifest-fields`, a manifest that cannot be split taken whole from base. Commits `refs/heads/kiln-grade/<task>/<sha>` under the project mutex, then publishes it (refspec already in `git/project.ts`). Exports `buildGraderTree()` and `touchesGuardrail(base, head)`, plus a `verifyGraded()` wrapper that runs `verifyHead` on the grader tree, and on the head as well when the guardrail is touched. Both must pass. | §2 P10, §7.3 | — |
| W2-02 | #22 | `engine/src/verify/` (owns `steps.ts`, `run.ts`, new files) | Full §7.4 sequence (1)–(6): `setup-install` from `/grader` with `--ignore-scripts`/no pnpmfile, then rebuilding only the allowlisted packages; kill; a git-free integrity check in a helper container (`find`, compared with `/grader`, `dependency_paths` skipped); clearing `writable_paths`; a read-only checkout with guardrail files bind-mounted read-only from `/grader`; `setup-generate`; the integrity check again after `verify`. Uses the fresh DB from W2-04. Also owns `kit/images/verify/`. | §7.4, I11 | 21, 24 (the issue lists only 21; the DB comes from 24) |
| W2-03 | #23 | `engine/src/gates/` (new), `kit/lint-scaffolds/` (new), `kit/templates/scripts/verify` (V2 hook only) | Diff check in `engine.git` (deleted or skipped tests, a new `eslint-disable`, `@ts-ignore`, `@ts-expect-error`, `.only`, `pytest.mark.skip` …) giving facts that week 2 records in the dossier. Tier `high` is a later stage. V2 arch rules: see owner decision D2. `docs-lint`. | §2, §7.2, §11 | — |
| W2-04 | #24 | `engine/src/workspace/` (owns `slot.ts`, new `ports.ts`, `db.ts`) | Port offset per slot (`base + slot*10`), a DB service container on the slot network, one fresh database per grading run created from a clean template, `DATABASE_URL`/`PORT` in the explicit env, everything labelled and removed with the slot. | §4.1, §7.4 | — |
| W2-05 | #25 | `spec/verdict.schema.json`, `engine/src/contract/verdict.ts` (new), `engine/src/context/eval-brief.ts` (new), `kit/skills/evaluate/` (new) | Verdict schema: accept/reject, pass/fail for `functional`, `scope`, `tests`, `code_quality` and each AC, findings with `file:line`, severity and repro, and no overall score. Typed loader with size limits. Evaluator brief built from task, contract, diff and evidence, with no implementer summary and no commit messages. Skill `evaluate` with a relaxation check and 3–5 graded examples, at least 2 of them rejects. | §6.3, §5.6, §4.5 | — |
| W2-06 | #26 | `engine/src/evaluate/` (new), `kit/images/eval/` (new), `kit/settings/evaluator*` (new) | App container: the grading sequence of W2-02 up to `start` + `healthcheck`. Eval container with its own checkout of the exact SHA. Claude `--bare` + `apiKeyHelper` + `--strict-mcp-config`, no Bash, Playwright MCP. Verdict read from stdout and validated. After the run, HEAD (via bundle) and a clean `git status` are checked: any change discards the verdict and blocks the task. Assert that evaluator (runtime, model) ≠ every implement run. I5 (week 2 part) and I10 tests. | §6.3, §7.4, I5, I10 | 22, 24, 25 |
| W2-07 | #27 | `engine/src/run/` (owns `loop.ts`, `steps.ts`, `plan-stage.ts`) | Implement ⇄ Verify ⇄ Evaluate: findings go back to the brief, `max_attempts` shared by verify fails and rejects, infra failures of verify/evaluator never count as a reject, out of attempts → BLOCKED with a summary. Evaluator reviews the contract once at Plan, and two objections → BLOCKED. Evidence and verdict go into the dossier. | §6.1, §6.2, §4.2 | 26 |
| W2-08 | #28 | needs a person | Dry-run on 5 seeded-bug PRs + 5 clean PRs, with a real key and labels a person confirms. | §6.3, §11 | 27, #19 |

Shared files with one owner: `kit/templates/scripts/verify` belongs to W2-03. W2-02 needs it to work without `.git` and says so in its PR if a change is required. `engine/src/run/loop.ts` belongs to W2-07. W2-06 exports `evaluateHead()` and does not wire it into the loop.

## Build order
1. 21, 23, 24, 25 (in parallel)
2. 22
3. 26
4. 27
5. 28 (the owner, after #19)

At most five implementers at once. Docker tests run one at a time on this machine: an implementer checks `uptime` first and does not start `pnpm test:docker` while another one is running. A PR is merged after CI passes on its exact head and a different agent accepts it.

## Owner decisions
Decided on 2026-12-17: **D1 follows the code**, **D2 is option A** (dependency-free script), **D3 is approved** (all three), D4 is open.

- **D1, spec vs code (blocks 21, 22).** The code differs from the spec in two places, and both were decided earlier but not yet written into the spec:
  (a) `kit/guardrail-paths` does not list `kit/**` or `spec/**`, while spec §7.3 does. The reason is in the file: they would block every product with a `spec/` folder.
  (b) `verifyHead` passes only on exit 0 **and** evidence that does not contradict it (`vetoed`), while spec §7.4 says the exit code alone decides.
  Week 2 builds on the code as it is. The owner updates §7.3 and §7.4; until then agents follow the code on these two points and do not report them as a conflict.
  Amended on 2026-12-17: **no guardrail is dropped.** `kit/guardrail-paths` (the list for every product) stays as it is. The Kiln repo guards its own `spec/**`, `kit/**` and `docs/lessons/**` in `.kiln/guardrail-paths`, the per-project list of spec §7.3. W2-01 reads that per-project list from base and adds it to the kit list (it can only add). `engine/test/ratchet/` pins every list so that it can only get stricter.
- **D2, arch lint (blocks the V2 part of 23).** Option A: a dependency-free arch check in the kit (forbidden import edges declared in `.kiln/`, checked by a small Node script, the same approach as `guardrails/imports.ts`). Option B: `dependency-cruiser` in product repos, which needs approval. The diff check and `docs-lint` do not wait for this.
- **D3, packages and images for tests (blocks 22, 24, 26).** A `postgres` image for the slot DB. `prisma` from the registry inside a `test:docker` fixture (I11 Prisma criterion). `@playwright/mcp` and Chromium in `kit/images/eval/`. None is an engine dependency, but each one is new software pulled at test time.
- **D4, real keys (part of 26, all of 28).** `--bare` with `apiKeyHelper` and Playwright MCP opening the app through the proxy can only be proven with a real spend-limited key. Without one these rows are reported "needs a person", as in week 1.

## Exit criteria only the owner can close
- Dry-run catches ≥ 4/5 seeded PRs and wrongly rejects ≤ 1/5 clean PRs (#28).
- ≥ 50% of tasks fix themselves after at least one failed verify or evaluate (real tickets, after #19/#20).
- Evaluator `--bare` authenticates through `apiKeyHelper`, loads Playwright MCP, and its browser opens the app while the proxy variables are set (real key).

Everything else in the week 2 exit criteria needs a test. After #27, a docs PR adds `docs/acceptance/week-2.md`, which lists each criterion as met, not met or needs a person, as week 1 did.
