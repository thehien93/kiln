# Week 1 plan: single agent harness

Goal (spec §11): `kiln run <task.yaml>` lets one agent complete a Task Contract by hand-started run, inside a container, with durable handoffs and pushed checkpoints.

Not in week 1: tracker, scheduler, full state machine, evaluator, grading container, risk tiers, merge queue, reflect.

## Modules and owners
Each module belongs to one issue. Other issues use its exported functions and do not edit it.

| # | Module | Content | Spec | Needs |
|---|---|---|---|---|
| W1-01 | root, `engine/` | package, tsconfig, test scripts, `kiln --help` entry | §10 | none |
| W1-02 | `spec/`, `engine/src/contract/` | JSON Schemas (project, task, plan, handoff, verify-result) + YAML/JSON loaders with typed errors | §2, §3, §5.2, §6.1 | 01 |
| W1-03 | `engine/src/store/` | SQLite: tasks, runs, events (append-only), run index, push state keyed by ref. Handoff content lives in the dossier (08); the store keeps only its number, run and checksum | §4.7, H7 | 01 |
| W1-04 | `engine/src/git/` | safe git runner, `engine.git` + `mirror.git`, publish, per-project mutex | §7.4 rules 3, 5; I6 | 01 |
| W1-05 | `docs/spikes/` | container spike: measured results or a replacement for every item | §7.4 Spike | none |
| W1-06 | `engine/src/workspace/` | runner image, slot create/exec/destroy, explicit env, mounts, egress allowlist | §7.4; I1, I2, I7 | 01, 05 |
| W1-07 | `engine/src/transfer/` | workspace clone pinned to a SHA, bundle over stdout, I8 check | §7.4 rules 1, 4; I8 | 04, 06 |
| W1-08 | `engine/src/dossier/` | Task Dossier, handoff storage, journal, checksum, `progress.json`. Takes the verify result and diff facts as inputs; 15 wires them in | §5.1, §5.2, §5.5 | 02 |
| W1-09 | `engine/src/context/` | deterministic brief with a token budget, `contract.md` rendering | §5.1, §5.3, §6.1 | 02, 08 |
| W1-10 | `engine/src/adapters/agent/` | `AgentRunner`, Claude and Codex arguments, event parsing, stall/timeout/budget, smoke test of the real CLIs that needs no key | §7.2, §10 | 02, 05 |
| W1-11 | `engine/src/publish/` | shared push routine, CI-path guard, secret scan before push, GitHub App token provider | H7, §7.2 | 03, 04 |
| W1-12 | `engine/src/checkpoint/` | kill before checkpoint, checkpoint commit, H8a restore, crash handoff, WIP commit, stale lock removal, recovery after an engine crash | H8, H8a, §5.5 | 03, 07, 08, 11, 14 |
| W1-17 | `engine/src/verify/` | disposable verify container on a clean export of the head, evidence read through a helper container | §5.5, §7.4, §11 | 04, 06 |
| W1-13 | `kit/templates/` | AGENTS.md, docs skeleton, project.yaml, Makefile, `scripts/verify` V1-V4, secret scan | §2, §2.1 | 02 |
| W1-14 | `kit/skills/`, `kit/settings/` | skills `execute` and `plan`, worker settings, guardrail globs | §5.4, §6.1, §7.3 | 02, 05 |
| W1-15 | `engine/src/cli/`, `engine/src/run/` | `kiln run`, `kiln pause`, `kiln resume`: the run loop | §5.7, §6.1, §7.2, §7.4 rule 2 | 06 to 12, 14, 17 |
| W1-16 | `engine/test/acceptance/` | I1, I2, I6, I7, I8, kill mid-run and CI-path tests with a fake agent in a real container | §7.4, §11 | 13, 15 |

## Build order
1. 01 and 05
2. 02, 03, 04
3. 06, 08, 10, 11, 13, 14
4. 07, 09, 17
5. 12
6. 15
7. 16

At most three implementers at once. A PR is merged after tests pass and a different agent accepts it.

## Only the owner can do
- Create and install the GitHub App on the trial repo (§7.2).
- Provide spend-limited model keys for the container.
- Choose the trial repo, which must hold no customer data.
- Confirm that no workflow on the trial repo exposes a secret to `kiln/*` branches (§7.2); `kiln doctor` automates this in week 3.
- Run 5 to 10 real tickets. The week 1 exit criterion "at least 5 of 10 tasks" cannot be met without this; tests with a fake agent do not replace it.
