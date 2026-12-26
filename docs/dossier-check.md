# The dossier check (issue #189, spec 5.1 H6)

The agent never writes to the dossier of its task. The engine checks that around every agent start (implement, plan, oops, evaluate, contract review): `run/dossier-guard.ts`, `aroundAgentRun`. The types hold it: `GuardedAgent.run`, `EvaluatorPort.evaluate` and `EvaluatorPort.reviewContract` take a `Proof` (`run/dossier-proof.ts`, a nominal type) as a required argument, and only `aroundAgentRun` makes one, so a call of any spelling without the guard does not compile. A ratchet (`engine/test/ratchet/agent-guard.test.ts`) keeps `makeProof` and `acceptDossier` out of every other file, refuses a cast to `Proof` and a synchronous snapshot in `run/` and `checkpoint/`.

## What is compared with what
1. Before the spawn: a snapshot of THIS task's dossier (read with asynchronous calls, so that the renewal of the lease and the lock keeps running). It is stored as the event `dossier.expected`.
2. After the agent ends, before the engine writes anything of that run: a second snapshot. What differs, minus the paths this process wrote meanwhile (`watchWrites` in `dossier/safe-fs.ts`), is a difference. The event `dossier.checked` records it. A difference ends the run as a policy failure and blocks the task; nothing is retried or repaired.
3. Between two runs of one process: the snapshot before the next spawn is compared with the state after the last intact comparison, minus what the engine wrote since.
4. After a kill: the recovery of the task compares a stored expected state that has no comparison (before it writes the crash handoff, `checkpoint/recover.ts`), then heals the journal and sweeps temp files.

## How a person ends the block
`kiln resume <task.yaml>` opens the runtime like `kiln run` (so it holds the task lock: it cannot run while an engine works on the task), prints the paths that differ from the last expected state, stores the dossier as it is (`dossier.accepted`, with its manifest), and puts the task back in the queue. The engine never accepts a difference by itself. The first run after that compares with the accepted state; any other change is a new difference.

## Bounds
At most 5000 paths and 256 MiB read per snapshot: over either, the snapshot is refused (`too_large`), which counts as a difference (fail closed), so no agent is started on a dossier that cannot be checked. A file over 1 MiB is not read; it is listed by size, mtime and inode.

## Over the bound: the way out
`kiln resume` refuses a dossier over the bound as well, and says so: it names the heaviest folders of `evidence/` (one per run). A person removes old evidence they do not need (never the contract, the handoffs or the journal), then `kiln resume <task.yaml>` accepts the smaller dossier. The block before the spawn names the same steps.

## Windows that stay open (named, not closed)
- A write that keeps size, mtime and inode of a file over 1 MiB is not seen.
- A foreign write between two runs to a path that the engine wrote in the same time (progress.json, the journal, a handoff it was about to write) is not seen: the check exempts every path the engine wrote.
- Across a restart of the process the first snapshot is trusted, unless a person accepted a state before (then that state is the basis).
- A foreign write that happens after the engine's last snapshot and before it ends is the next run's.

What would close them: a checksum of each engine write (each write of `safe-fs` stores the new hash of its path in the store), so that the expected state of the dossier is exact at all times, not only at the comparisons.
