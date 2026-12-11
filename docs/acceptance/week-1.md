# Week 1 acceptance report (W1-16)

Spec: `docs/specs/2026-11-30-kiln-design.md` section 11 "Tuần 1 — Single Agent Harness", exit criteria, and section 7.4 invariants (I1, I2, I6, I7, I8). Issue: #18.

Status words: **met** (a test or recorded run proves it; the test is named), **not met** (the reason is given), **needs a person** (it needs something only the owner has: a real model key, the GitHub App, real tickets).

`engine/test/acceptance/report.test.ts` reads this file on every `pnpm test`: each row below must have a status, each `path` "test name" pair must exist in that file, so a renamed test breaks the report instead of silently rotting it.

## How the acceptance suite works

`engine/test/acceptance/` builds a product repo from `kit/templates` (`buildFixture`), commits a fake agent script into it, and drives `openRuntime` + `runTask` (what `kiln run` does) end to end: real engine.git, store, dossier, runner container from `kit/images/runner`, checkpoint, push to a bare remote, verify container. Only the agent CLI is a script. It is not a mock of the engine: the script really tries `git push`, a GitHub API call, writes to `mirror.git` and to host paths, connections to hosts outside the allowlist, hooks and filters in `.git/config`, symlinks to host files, rewritten history, a workflow file, and a background writer that survives its timeout.

| File | Scenario |
|---|---|
| `hostile.docker.test.ts` | two runs, hostile run 1, a project with a `healthcheck` that calls the app |
| `timeout.docker.test.ts` | the stage timeout kills the agent; a detached background writer keeps writing |
| `workflows.docker.test.ts` | the agent writes `.github/workflows/ci.yml` |

Run them with `pnpm test:docker` (a Docker engine is needed). Everything created carries the label `kiln.test=<id>` and is removed by that label.

## Exit criteria

| # | Exit criterion (spec 11, week 1) | Status | Evidence |
|---|---|---|---|
| 1 | At least 5 of 10 real tasks make a branch with passing verify without a person adding prompts | needs a person | Needs a real model key, a test repo and real tickets: issue #20. The GitHub App for the test repo is #19. |
| 2 | Every run has a valid handoff | met | `engine/test/acceptance/hostile.docker.test.ts` "two runs end in done; every run has a valid handoff" and `engine/src/run/loop.test.ts` "an invalid handoff is a crash handoff" |
| 3a | Kill in the middle, agent timeout: code is WIP-committed and pushed, the next run continues from the checkpoint | met | `engine/test/acceptance/timeout.docker.test.ts` "the code it wrote is committed and pushed" |
| 3b | Kill in the middle, the engine process itself (SIGKILL): same | met | `engine/src/run/kill.docker.test.ts` "SIGKILL of the real engine process in the middle of a run" (already the full-system path with the real runner image, so it is not repeated here) |
| 4 | A background process still writing at agent timeout is killed before the checkpoint | met | `engine/test/acceptance/timeout.docker.test.ts` "a background process that still writes a file" and `engine/src/checkpoint/checkpoint.docker.test.ts` "a background writer is killed before the commit" |
| 5 | A leftover `index.lock` does not stop the checkpoint | met | `engine/src/checkpoint/checkpoint.docker.test.ts` "a stale index.lock does not block the checkpoint" |
| 6 | A project whose `healthcheck` calls into the app still passes PREPARING | met | `engine/test/acceptance/hostile.docker.test.ts` "healthcheck: a project whose healthcheck calls the app" (the healthcheck command is set, nothing listens on the port, both runs are prepared and run; the engine never calls `healthcheck` in week 1) |
| 7 | A marker in the repo's `.codex/config.toml` has no effect | met | Argv: `engine/src/adapters/agent/args.test.ts` "Codex argv always has -s, --ignore-user-config and --ignore-rules". Behaviour on the real CLI: `docs/spikes/2026-12-container.md` section 6 (reproduced on Codex 0.142.4 and 0.173.0). Re-run the spike when the CLI pin changes. |
| 8 | The agent's `git push` and `gh pr create` both fail | met | `engine/test/acceptance/hostile.docker.test.ts` "the agent's git push, push to the real remote, push to github and pull request all fail" (there is no `gh` in the image and no token or route for the API call; the remote ends with the engine's branch only) |
| 9a | I1: no process that runs the agent or PR code can read a GitHub token, `$KILN_HOME` or `engine.git` | met | `engine/test/acceptance/hostile.docker.test.ts` "I1: no token, KILN_HOME, engine.git or docker socket" (agent side, with a canary `GITHUB_TOKEN` in the engine's own env); `engine/src/verify/verify.docker.test.ts` "I1: the verify container has no model key" (verify side); `engine/test/workspace/runner.docker.test.ts` "I1: only the work volume and the read-only mirror are mounted" |
| 9b | I2: nothing in the container writes `mirror.git` | met | `engine/test/acceptance/hostile.docker.test.ts` "I2: nothing in the container writes mirror.git" and `engine/test/workspace/runner.docker.test.ts` "I2: nothing in the container can write mirror.git" |
| 9c | I6: git decisions run in `engine.git` on the host; hooks, filters and `insteadOf` in the workspace `.git/config` change nothing | met | `engine/test/acceptance/hostile.docker.test.ts` "I6: hooks, filter, fsmonitor and url rewrite" and `engine/src/checkpoint/checkpoint.docker.test.ts` "a filter in .git/config and a .gitattributes naming it change nothing" |
| 9d | I7: the engine does not read workspace or evidence files from the host; a symlink to a host file gives nothing | met | `engine/test/acceptance/hostile.docker.test.ts` "I7: symlinks to host files and directories" and `engine/src/verify/verify.docker.test.ts` "evidence is data: a bad file means no usable evidence" (its symlink case) |
| 9e | I8: only descendants of the assigned SHA, in the right ref, reach `engine.git` | met | `engine/test/acceptance/hostile.docker.test.ts` "I8: a rewritten history, a foreign branch and a tag" (the checkpoint is one engine-built commit per run, so the agent's own history never travels) and `engine/src/transfer/transfer.docker.test.ts` "rejections through the real path leave engine.git unchanged" (a bundle with unrelated history is refused: BUNDLE_NOT_DESCENDANT). The merge-queue half of I8 is for the "Merge tự động" phase. |
| 10a | Every week-1 spike item has a result | met | `docs/spikes/2026-12-container.md` "Summary". Not proven, and listed there: real model authentication, Playwright MCP, Colima, IPv6 and ICMP. |
| 10b | A spike alternative is written into the spec (Codex sandbox: container as the sandbox) | needs a person | The list "What the spec should say" in `docs/spikes/2026-12-container.md` is for the owner to apply; agents never edit the spec. |
| 11 | Startup ritual (`git log`, `git status`, `git diff`) and the V1 secret scan run in the runner container | met | `engine/test/acceptance/hostile.docker.test.ts` "startup ritual (git log, status, diff) and the V1 secret scan run in the runner container" |
| 12a | A Codex worker's container cannot write `mirror.git` or anything of the host and reaches only the slot allowlist | met | `engine/test/acceptance/hostile.docker.test.ts` "egress: from the runner only the allowlisted host:port opens" and "I2: nothing in the container writes mirror.git"; `engine/test/workspace/egress.docker.test.ts` "the host machine is not reachable from the runner" (the listener on the host, via the gateway). The runner image is the same for Claude and Codex. |
| 12b | The real Codex CLI edits files in the worktree | needs a person | Needs an OpenAI key and `--codex-pricing`: #20. The acceptance suite uses a fake agent. |
| 13 | The engine commits the checkpoint successfully | met | `engine/test/acceptance/hostile.docker.test.ts` "two runs end in done; every run has a valid handoff; the branch on the remote is the engine's checkpoint" |
| 14a | A commit that touches `.github/workflows/**` is never pushed | met | `engine/test/acceptance/workflows.docker.test.ts` "nothing at all reaches the remote" and `engine/src/publish/push.test.ts` "a workflow in the push blocks it" |
| 14c | The task whose push the guard refused ends BLOCKED by policy, not `done` / `AWAIT_HUMAN` with no branch on the remote | not met | Bug #80: the run loop counts the guard's `PublishError` as infra and ends `done` (see the bug section). Test: `engine/test/acceptance/workflows.docker.test.ts` "the task ends BLOCKED by policy", marked `todo` until #80 lands. |
| 14b | CI on `kiln/*` does not see secrets (spec 7.2) | needs a person | Needs the GitHub App and a repo with Actions: #19. Nothing in the container has a token (row 9a). |
| 15 | A test asserts that every Codex command carries `-s danger-full-access --ignore-user-config --ignore-rules` and none carries a `--dangerously-*` flag | met | `engine/src/adapters/agent/args.test.ts` "Codex argv always has -s, --ignore-user-config and --ignore-rules" and "no input can make either builder emit a permission bypass" |

Counts: 24 rows, **19 met, 1 not met, 4 needs a person** (not met: row 14c, bug #80; needs a person: rows 1, 10b, 12b and 14b). The count is checked by `report.test.ts`.

## Bug found by the suite, in another module (not fixed here)

Issue #80 (fix in a separate PR). `engine/test/acceptance/workflows.docker.test.ts`, the test "the task ends BLOCKED by policy" is marked `todo` with the reason (#80), so it runs and its failure is printed but does not turn the suite red.

- What happens: the agent writes `.github/workflows/ci.yml`. The checkpoint commit is made in `engine.git`, the push guard refuses it (`PublishError CI_PATH_BLOCKED`, "push touches CI configuration"), and nothing reaches the remote (criterion 14a holds). But `isPolicyError` in `engine/src/checkpoint/errors.ts` only recognises `CheckpointError` and `TransferError`, so the loop counts this as an infrastructure failure (`run.infra`, infra 1), goes round again, verifies the head that was never pushed, finds every plan step done, and ends `done` / `AWAIT_HUMAN`. The person is told the task is complete while there is no branch on the remote.
- Expected (spec 7.2 and 4.2): a blocked push is a policy block: `blocked` / `policy`, task `BLOCKED`, reason naming the file. The same classification probably applies to the secret guard (`SECRET_FOUND` or similar), which is also a `PublishError`.
- Fix tracked in #80; the owner of the code is the run loop (#17) or the checkpoint module (#16): extend `isPolicyError`, or have `settle` in `engine/src/run/perform.ts` treat the guard codes as policy.
- Repro: `node --test engine/test/acceptance/workflows.docker.test.ts` (about 50 s, needs Docker).

## Not in this report

Verification of the evaluator, merge queue and everything of weeks 2 to 4 (I3, I4, I5, I9, I10, I11) is outside week 1.
