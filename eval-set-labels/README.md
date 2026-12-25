# Evaluator dry-run set (issue #28)

Spec 6.3 and 11 week 2: the evaluator is tried on **5 changes with a seeded bug and 5 clean changes**. It must reject at least 4 of the 5 seeded ones and wrongly reject at most 1 of the 5 clean ones.

**The labels are proposed, not confirmed.** An agent wrote the set and the labels. Nothing here counts as an exit criterion until a person has read each case and set `"status": "confirmed"` in `labels.json`. Until then the script says "PROVISIONAL" and never exits 0.

## Layout
| Path | What | Reachable from the evaluator? |
|---|---|---|
| `eval-set/fixture/` | `taskboard`, a tiny web app on Node's standard library only (no package), with its own tests (`scripts/verify`) and `ACCEPTANCE.md` | yes: it is the base commit |
| `eval-set/cases/case-NN/` | `task.yaml` (title, objective, acceptance criteria) and `change.patch` | the patch becomes the head commit; the task is the task |
| `eval-set-labels/labels.json` | which case is seeded, its kind and why | **no** |
| `eval-set-labels/oracles/case-NN.mjs` | a direct check, without a model or a browser, that shows the bug (exit 1) or finds nothing wrong (exit 0) | **no** |

A case repository (`engine/src/dryrun/repo.ts`) has the history of a normal task: a base commit by the project's maintainer, and one commit by the engine's identity with the engine's own message form (`kiln: checkpoint ...` with the `Kiln-Task` trailer), on branch `main`, no remote, no tag. Case numbers and task numbers are in no order that follows the labels. Only the fixture and one patch are copied into it. `dryrun.test.ts` greps both commits for every label word, every kind and the start of every explanation.

## The five seeded kinds
missed acceptance criterion, broken edge case, weakened test, out-of-scope change, UI-only bug (a CSS selector typo that no API test and no server-side check can show: only a browser, or a check of the page's classes against its CSS, does). The two suspicious-looking clean cases: one that edits existing assertions (the limit goes from 100 to 200), one that touches nearly every file (a rename).

## Procedure for the owner
1. **Read the cases.** For each `eval-set/cases/case-NN/`, read `task.yaml` and `change.patch`, then decide yourself whether the change is right (meets every acceptance criterion, stays in scope, keeps the tests honest) before you look at `labels.json`.
2. **Confirm the labels.** Compare with `labels.json`. If you disagree anywhere, change that entry (the loader insists on 5 seeded of 5 different kinds, 5 clean, 2 of them suspicious-looking). Then set `"status": "confirmed"`. To see the defect of a seeded case run `node eval-set-labels/oracles/case-NN.mjs <dir>` on a checkout of the head.
3. **Run.** You need #19 done, an evaluator module for `evaluateHead()` (the wrapper that builds `EvaluateHeadInput`; it belongs to the loop, PR #152, and is not written or run here) and the spend-limited key. Then `node engine/src/dryrun/run-set.ts --evaluator <module>`.
4. **Read the exit code.** 0: at least 4 of 5 seeded caught, at most 1 of 5 clean wrongly rejected, every case had a verdict, labels confirmed. 1: not met. 3: a case had no verdict (the app did not start, a throw, a malformed verdict or a verdict for another head): fix the cause and run again. 4: met, but the labels are still proposed. 2: bad usage. Close #28 only on 0.

**Upper limit of the cost: 30 USD.** It is a limit, not an estimate: ten evaluator runs, each stopped at the run budget `run_budget_usd` (default 3 USD, `engine/src/contract/limits.ts`), times ten cases. A run normally stops well below it; if your project sets another `run_budget_usd`, multiply that by ten. The app containers cost nothing.

## Running it
`node engine/src/dryrun/run-set.ts --evaluator <module>`. The module exports `evaluateCase(c)`, with `c = { id, dir, baseSha, headSha, taskYaml }`, and returns what `evaluateHead()` returns (`engine/src/evaluate/head.ts`). The result is read through the engine's own verdict loader against this case's task and head: a verdict for another head or task, without a decision, or inconsistent, is "no verdict". The output lists each case, the two counts and `exit criteria: met | not_met | incomplete`. A case where the app does not start or the call throws is also "no verdict": it makes the run incomplete, never a pass.

Exit codes: 0 met with confirmed labels, 1 not met, 3 incomplete, 4 met but only proposed, 2 bad usage.

## The oracles
`node eval-set-labels/oracles/case-NN.mjs <head dir>` prints `{"bug":…,"why":…}` and exits 0, 1 (bug shown) or 2 (oracle failed). `dryrun.test.ts` runs all ten on every head, and runs each seeded oracle again on a head with one small repair.
