# Worker settings

`claude-worker.json` is passed to Claude workers with `--settings` and is also written to `$HOME/.claude/settings.json` of the runner container after it starts (HOME is a tmpfs). JSON has no comments, so the reasoning is here.

## What this file is: the second layer
The first layer is outside the model's reach: the per-slot container (no GitHub token, no host mounts), the `--internal` network with an egress allowlist proxy, and the engine's own push guards (the engine alone pushes, from `engine.git`, after checking the diff). These deny rules catch an honest agent that tries the obvious thing, and give it a clear "denied" instead of a network timeout. They do not hold against an agent that wants out.

## What the rules do not stop
- Any other way to run the same thing: `sh -c '...'`, `bash -c`, `env curl`, `node -e`, `python -c`, a script the agent writes and runs. A prefix rule sees the first command only.
- Reading a secret that git already tracks: `git log -p`, `git diff`, `git grep`, `git blame` can print a committed `.env`. `git show` and `git cat-file` are denied here, but the others are needed for work. Tracked secrets must not be in the repo.
- Reading a secret through a path the rules do not name (a symlink target, `cat` of a file with another name).
- Hooks and MCP: `disableAllHooks` and `enableAllProjectMcpServers: false` are set, but the real lock is `--setting-sources user` plus `--strict-mcp-config`.

## Rule syntax facts (tested with the real CLI, see `engine/src/guardrails/settings.test.ts`)
- Claude's Bash auto-approves some read-only commands even in `dontAsk` mode (`git show` ran with no allow rule), so a command that must not run needs a deny rule, not just a missing allow.
- `Bash(git push:*)` does not match `git -C sub push`, `git --no-pager push` or `git -c x=y push`. The `git * push`, `git * push *` and `git * commit` forms catch them. `git -c ...` is denied outright, because an alias can turn any word into `push`.
- A deny rule beats an allow rule. The engine adds project commands (`commands.verify`, setup targets) with `--allowedTools`; they cannot reopen anything denied here.
- `Read(**/.env.*)` plus `Read(!**/.env.example)` (and `.sample`, `.dist`) denies every `.env.<name>` and keeps the three template names readable, and this works at every depth: the real CLI reads `sub/.env.example`, `sub/.env.sample` and `sub/.env.dist` (tested). Every other `.env.<name>`, nested or not, stays denied. Character classes such as `[!esd]` are not supported in rules.
- Edit rules on instruction files only stop the Edit and Write tools; a Bash redirect is not covered. The engine restores those files before every spawn (spec 7.4 rule 2e), and that is the real guard.
