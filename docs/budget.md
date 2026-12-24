# Budget and pause

Spec 7.2 (budget and kill-switch rows). Code: `engine/src/budget/`, `engine/src/run/switches.ts`.

## Limits (in `limits:` of `.kiln/project.yaml`)
| Field | Default | Meaning |
|---|---|---|
| `run_budget_usd` | 3 | most one run may spend (`--max-budget-usd`), cut to what the task and the day have left |
| `task_budget_usd` | 40 | most one task may spend; reaching it BLOCKS the task |
| `daily_budget_usd` | **100** | most all tasks of the project may spend in one day; reaching it stops new spawns of the project (the task is not blocked) |
| `budget_time_zone` | `UTC` | IANA zone whose midnight starts the day (`Asia/Ho_Chi_Minh`; not an offset such as `+07:00`) |

`daily_budget_usd` is not in the spec 2 example. A project that does not set it gets 100 USD per day, never "no limit".
`kiln status` (issue #38) must show the value in force and where it came from.

## How the money is counted
One source: the `run.cost` events. It is summed in SQL (`engine/src/store/spend.ts`), per run:
- the run reported a valid cost: that cost (several valid events add up);
- any other run (still running, crashed, killed, or its cost event is not a valid number, or not JSON): the latest valid amount reserved for it, which is the most it may spend. Never 0;
- a run with no reservation record (a database from before this change): `run_budget_usd`.
Cost events that belong to no run are added.

A run counts in full in EVERY day it overlaps, from its reservation to its end. While it is in progress, or when it ended without a cost, it counts at its reserved maximum in each of those days. This overcounts a run that crosses midnight, which is the safe side.

A question reads at most `MAX_SPEND_RUNS` (5000) runs. One more and the answer is "stop" with the reason `spend_scan_limit`, never "enough budget"; a person must look. There is no index on `events.run_id`: the queries use `events(task_id, seq)`. An index belongs in a migration, which waits for #29's migration to land.

The day is a calendar day of `budget_time_zone`. On a DST day it is 23 or 25 hours long; where midnight does not exist (clocks jump forward at 00:00) the day starts at the instant of the jump.
Codex has no budget flag, so its run can exceed the reserved amount; the real cost is counted once reported.

## The gate
Every spawn of every role (plan, implement, evaluate, rebase, `oops`) goes through `reserveWithBudget`. It checks the kill switch, the scan limit, the task budget and the day budget and inserts the run and its `run.reserved` event in one write transaction, so parallel workers (in any process) cannot spend the same money twice. The decision is data: `kill_switch`, `spend_scan_limit`, `task_budget` or `daily_budget`. The loop turns `task_budget` into BLOCKED (`budget`) and the others into a paused end that changes no task state. A ratchet (`engine/test/ratchet/run-reservations.test.ts`) keeps the store's own reservation out of every other module.

## What the owner sees
`dailyBudgetReport` (`engine/src/budget/report.ts`) returns the spent amount, the limit, the zone, whether each is a default, and the day window. `kiln pause --project`, `kiln resume --project` and the message of a daily-budget stop print it; `kiln status` (#38) uses the same function. The limit comes from the project file in the current directory, else from `projects/<id>/budget.json`, which a run writes when it starts (a hint for people, never read by the gate).

## Pause
`kiln pause --project X` writes `$KILN_HOME/kill-switch/pause.X` (who: `KILN_USER`, else `USER`; when: the clock), flushed to disk before the rename. It survives a restart, stops new spawns of that project only, and `kiln resume --project X` removes it. A project is known when `$KILN_HOME/projects/X` exists (a run started there) or `./.kiln/project.yaml` loads and has `id: X`, so a project can be paused before its first run. Any other name is an error.
