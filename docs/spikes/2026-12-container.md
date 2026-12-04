# Container spike (W1-05): what actually works on this machine

Date: 2026-12-03. Spec: `docs/specs/2026-11-30-kiln-design.md` §7.4 "Spike tuần 1", §7.2, §10. Scripts: `docs/spikes/container/`. Raw output of every run: `docs/spikes/container/results/`.

This is evidence, not product code. Nothing here edits the spec; where a result contradicts it, the section "What the spec should say" lists the correction.

## Summary

| # | Spike item | Verdict |
|---|---|---|
| 1 | Container runtime, slot create/destroy, volume install | **PASS** on OrbStack. On a machine already busy with other work (load average 11 to 19): runner-only slot 0.2 to 0.3 s to create and about the same to destroy; with Postgres ready in 1.4 to 2.2 s. Under 8 CPU-burner containers everything is 4 to 10x slower (ranges in section 1). Colima: not tested. |
| 2 | `git clone --no-local` from read-only `mirror.git`, `/etc/gitconfig` safe.directory | **PASS**, with a surprise: on OrbStack the bind-mounted mirror is shown as owned by the caller, so the ownership problem only reproduces with a real foreign owner. The spec's claim about `-c safe.directory` is confirmed. |
| 3 | `docker exec … git bundle create -` to stdout, then `git fetch` on host | **PASS** from two different container uids to host uid 501. |
| 4 | Codex `-s workspace-write` sandbox inside the container | **FAIL with Docker's default seccomp profile. PASS only with a relaxed seccomp profile** (no extra capabilities, not privileged). `.git` is **not writable** inside that sandbox. **Decision for week 1: keep Docker's default seccomp profile and run Codex with `-s danger-full-access`**, the fallback §7.2 already allows (trade-offs in section 4). |
| 5 | Claude `--bare` + `apiKeyHelper` + `--strict-mcp-config --mcp-config` | **PASS up to the authentication step.** Real authentication and Playwright MCP: **not verified: needs key / package not approved**. |
| 6 | Files each CLI auto-loads vs `AGENT_INSTRUCTION_GLOBS` | **Done for eager loading and for loading after a tool call (lazy), on both version pairs. Not claimed complete**: only the paths in the fixture were tried. Loaded files outside the globs: `@import` targets (also nested ones), plus `../CLAUDE.md` above the repo. `-s danger-full-access` without `--ignore-user-config` loads the repo's `.codex/config.toml`. `--setting-sources user` drops all repo context for Claude. |
| 7 | Egress allowlist | **PASS** for TCP and DNS by name, and for the Mac's IPv4 addresses: allowed host connects, others refused, a process ignoring proxy variables gets nothing out. **IPv6 and ICMP are unproven** (the control cannot use them either). |

Criteria not met: none of the issue's checkboxes is unmet, but items 4 and 5 carry the "not verified" parts named above. Item 4 was an owner decision; the week-1 outcome is recorded in section 4.

## Environment

| | |
|---|---|
| Runtime | OrbStack, Docker server 29.4.0 linux/arm64, kernel `7.0.14-orbstack-00380-ga7e0a2dc9535`, 8 CPUs, 8 GiB |
| Base image | official `node:24-bookworm-slim` (git 2.39.5 from Debian, pnpm 10.34.9 added in the image) |
| Image user | uid 1001 `kiln`, `/work` owned by it so a fresh named volume inherits the ownership |
| Pinned CLIs (spec §10) | Claude Code 2.1.332, codex-cli 0.142.4, installed with `npm install -g` inside the image |
| Host CLIs (this machine) | `claude --version` = **2.1.335**, `codex --version` = **0.173.0** |
| Second image | same Dockerfile with the host versions, to see whether the spec's pins have gone stale |

**The host CLIs differ from §10** (Claude 2.1.335 vs 2.1.332, Codex 0.173.0 vs 0.142.4). Every behavioural result below (sandbox matrix, file inventory, `--bare` run) was run on both images. The results were identical with two exceptions found in the second round: Codex 0.142.4 loads the repo's `.codex/config.toml` under plain `-s danger-full-access` and 0.173.0 refuses to (section 6), and the lazy-loading test could not be exercised on Codex 0.173.0 (its requests carry no tools array). The pin in §10 still needs a decision: npm `latest` is 2.1.335 and `stable` is 2.1.332 for Claude Code; Codex `latest` is 0.173.0.

Everything created carried `kiln.test=spike-ca959560` (the first round of this report used `spike-b22e79ab`; images were rebuilt for the second round) and was removed by that label only. Every script now installs a trap on EXIT, INT and TERM that runs the label cleanup, and `lib.sh` refuses to run with a missing or malformed id; section "Cleanup evidence" shows an interrupted run. No prune was run. No credential file was read; the only keys in any log are literal fake strings (`sk-ant-fake-…`, `sk-ant-HELPER-KEY-not-real`) sent to a local mock on a `--network none` container, or to a proxy that refused them.

---

## 1. Runtime: slot create/destroy and install on a volume

Script: `01-slot-timing.sh`. Output: `results/01-slot-timing-idle.txt` and `results/01-slot-timing-load8.txt`.

A slot here is one `--internal` network, one named volume, a runner container (`--cap-drop ALL`, `no-new-privileges`, read-only rootfs, tmpfs `/tmp` and HOME), and optionally a Postgres container.

**Load conditions matter, and this machine was never quiet.** The "no extra load" run is idle only as far as this spike goes: the host load average was 11.1 / 19.0 / 33.4 before it and 16.4 after, because other agents and the owner's other projects were running. The loaded run added 8 CPU-burning containers on an 8-CPU VM (load average 16 to 28 during it). Treat these as ranges for a busy developer machine, not as best-case numbers. A reviewer measuring slot creation at 1.3 to 1.8 s on a busy machine is consistent with the loaded column.

| Measure (5 runs each) | Busy machine, no extra load | Plus 8 CPU burners |
|---|---|---|
| Runner-only slot: create | 214 to 267 ms | 902 to 1202 ms |
| Runner-only slot: first `docker exec` | 63 to 73 ms | 170 to 246 ms |
| Runner-only slot: destroy | 227 to 266 ms | 884 to 1125 ms |
| Slot with Postgres: create | 394 to 597 ms | 2.0 to 9.3 s |
| Slot with Postgres: until a real query succeeds | 1.0 to 1.6 s after create | 0.5 to 10.2 s after create |
| Slot with Postgres: destroy | 283 to 315 ms | 1.1 to 5.4 s |

Dependency install with a frozen lockfile (`pnpm install --frozen-lockfile --ignore-scripts`; yaml, ajv, typescript, @types/node, eslint, vitest, prettier: 3063 files), five interleaved reps, volume vs host bind mount (virtiofs):

| Where `node_modules` and the store live | Cold (empty store) | Warm (store hot, modules empty) |
|---|---|---|
| Named volume, busy machine | 2.7 to 6.0 s (one 6.0 s outlier, the rest 2.7 to 3.1 s) | 0.80 to 0.98 s |
| Bind mount, busy machine | 2.95 to 3.8 s | 1.3 to 1.6 s (one 3.0 s outlier) |
| Named volume, plus 8 burners | 5.9 to 8.8 s | 3.0 to 4.3 s |
| Bind mount, plus 8 burners | 9.3 to 11.0 s | 5.8 to 7.1 s |

`tsc --version` ran from `node_modules` on the volume. Cold installs are dominated by the registry download and are noisy, so cold volume vs bind is a tie. In every warm rep of these two runs the volume was faster than the bind mount, but a reviewer's run on a busy machine had the bind mount faster once, and my first-round run showed a similar spread. So the data supports "the volume is not slower" and does not support a fixed speed-up factor. This is a small tree; a large repo was not measured.

**Verdict: PASS.** A slot is usable in well under a second (runner only) to a few seconds (with a database) on a busy machine, and the cost grows several-fold when the machine is saturated. Plan timeouts for slot creation in seconds, not milliseconds. Use named volumes for workspace and caches; do not rely on any particular speed-up over bind mounts.

Not verified: Colima (not installed here, and installing it on the host is out of scope). OrbStack is the runtime this spike supports.

## 2. `git clone --no-local` from a read-only `mirror.git`

Script: `02-git-mirror-bundle.sh`. Output: `results/02-git-mirror-bundle.txt`. Setup: host uid 501 owns `mirror.git` and `engine.git`; the runner is uid 1001 with the mirror mounted `:ro`, `/etc/gitconfig` containing `[safe] directory = /mirror.git`.

```
$ docker exec runner sh -c 'id -u; stat -c "owner uid=%u" /mirror.git; grep " /mirror.git " /proc/mounts'
1001
owner uid=1001 mode=755
mac /mirror.git virtiofs ro,relatime 0 0
$ git clone --no-local /mirror.git /work/ws      -> rc=0, log shows c3 c2 c1
```

**Surprise.** OrbStack's virtiofs shows a host-owned bind mount as owned by whichever uid looks at it (`owner uid=1001` although the host owner is 501). So the "repo owned by another uid" failure from the spec never occurs with a bind mount here: the negative controls (`GIT_CONFIG_NOSYSTEM=1`, with and without `-c safe.directory`) all cloned fine on the bind mount.

To test the spec's claim for real, the same mirror was copied into a volume owned by uid 501 and mounted `:ro` for uid 1001:

```
owner uid=501
-- with /etc/gitconfig safe.directory (image default):                    rc=0
-- GIT_CONFIG_NOSYSTEM=1:                                                 fatal: detected dubious ownership ... rc=128
-- GIT_CONFIG_NOSYSTEM=1 + git -c safe.directory=/mirror.git clone ...:   fatal: detected dubious ownership ... rc=128
-- GIT_CONFIG_NOSYSTEM=1 + GIT_CONFIG_COUNT/KEY/VALUE env (safe.directory): fatal: detected dubious ownership ... rc=128
```

So: `/etc/gitconfig` works; the command-line `-c` does not (the spec was right); the env-var config route does not either. **Verdict: PASS.** The `/etc/gitconfig` entry stays because other hosts (Linux, Colima, a volume-held mirror) do need it.

I2 (nothing in the container can write `mirror.git`), from the same run:

```
touch /mirror.git/x                       -> Read-only file system (uid 1001 and root)
git update-ref refs/heads/evil HEAD       -> cannot lock ref ... Read-only file system, rc=128
git push /mirror.git HEAD:refs/heads/evil -> remote rejected (unpacker error), rc=1
mirror fingerprint (sha of every file + file count) before == after: PASS
```

Spec §7.4 rule 3 (hostile `.git/config`): a `post-commit` hook and `core.fsmonitor` planted in the workspace `.git` ran during a plain `git add/commit` (control: both marker files appeared), and did not run with `-c core.hooksPath=/dev/null -c core.fsmonitor=false … commit --no-verify` nor with `status` under the same flags (markers absent). **PASS.**

## 3. Bundle over stdout, fetched on the host

```
docker exec runner git --git-dir=/work/ws/.git --work-tree=/work/ws -c core.hooksPath=/dev/null bundle create - kiln/t1 ^<base>  > t1.bundle
bundle rc=0 bytes=841   ->   git -C engine.git bundle verify t1.bundle   (valid)
git -C engine.git fetch t1.bundle refs/heads/kiln/t1:refs/heads/kiln/t1  rc=0
RESULT bundle round trip: PASS
git merge-base --is-ancestor <delivered base> kiln/t1  -> true (the I8 ancestry check runs on the host)
```

Second uid: a container run as uid 2002 cloned the same read-only mirror, committed a 300 kB random binary file, wrote the bundle to stdout (300503 bytes, binary-safe through `docker exec` without `-t`), and the host verified and fetched it. A bundle that carries an extra ref (`evil-ref`) is visible before fetching: `git bundle list-heads` prints both `refs/heads/kiln/t1` and `refs/heads/evil-ref`, so the I8 "foreign ref" rejection can be done on the host from the listing alone.

Notes for W1-06: `bundle create - <ref> ^<base>` needs the base to exist on the host side for `verify`/`fetch` (it does: `engine.git`). Use `docker exec` without `-t` or stdout gets CRLF-mangled.

**Verdict: PASS** between uid 1001 (and 2002) in the container and uid 501 on the host.

## 4. Codex sandbox inside the container

Script: `03-codex-sandbox.sh`, helper `make-seccomp.py`. Output: `results/03-codex-sandbox-{pinned,host}.txt`.

What exists without login: `codex sandbox` ("Run commands within a Codex-provided sandbox"; on Linux it runs a bubblewrap-based helper, which I take to be the one `codex exec` uses for tool calls; I could not confirm that without a key). `codex sandbox -C <dir>` insists on `-P <profile>`, so the script `cd`s into `/work` and passes the built-in `-P :workspace`. Built-in profiles seen: `:workspace`, `:read-only`.

Matrix, all as uid 1001, `--cap-drop ALL`, `no-new-privileges`, not privileged:

| Variant | Codex sandbox starts? | Error |
|---|---|---|
| V1 Docker default seccomp, no caps | **no** | `bwrap: No permissions to create a new namespace` |
| V2 default seccomp, default capabilities | **no** | same |
| V3 `seccomp=unconfined`, no caps | **yes** | |
| V4 `seccomp=unconfined` + `systempaths=unconfined` | yes | |
| V5 default seccomp + `CAP_SYS_ADMIN` | **no** | `bwrap: pivot_root: Operation not permitted` |
| V6 `CAP_SYS_ADMIN` + unconfined + systempaths | yes | |
| **V7 custom seccomp = Docker default + unconditional allow of `unshare setns clone clone3 mount umount2 pivot_root`, no caps** | **yes** | |
| V8 V7 + `systempaths=unconfined` | yes | |
| **V9 = V7 in the runner shape W1-06 would use**: `--read-only` rootfs, tmpfs `/tmp` and HOME, named volume at `/work` | **yes**, on both Codex versions, same allow/deny table as V7 | harmless `WARNING: could not create PATH aliases` because `CODEX_HOME` did not exist |

So the container does not need to be privileged and does not need `CAP_SYS_ADMIN` (adding it does not help under the default profile). What blocks Codex is Docker's default seccomp profile, which only allows namespace-creating syscalls to processes holding `CAP_SYS_ADMIN`. V7 is a profile that works; it was not minimised. `systempaths=unconfined` is not needed.

What the sandbox enforces once it runs (V3, V4, V6, V7 identical; both Codex versions identical):

```
ALLOWED write in cwd (/work/f)
DENIED  create .git/x in cwd repo        DENIED  modify .git/config      DENIED  git add + commit in cwd repo
DENIED  write .codex/x (dir exists)      DENIED  write .agents/x (dir exists)
ALLOWED write .gitx/x (control dir, proves the denials are about the name, not about "dot dirs")
DENIED  write /etc/x                     DENIED  write $HOME             ALLOWED write /tmp/x
ALLOWED read /etc/passwd                 DENIED  outbound TCP to 1.1.1.1:443 (network is off inside the sandbox)
```

**Answers to the issue's questions.**
- Does the `workspace-write` sandbox run in a container? **Only with a relaxed seccomp profile.** With Docker's default it fails (V1, V2).
- Is `.git` writable? **No.** The workspace root is writable, `.git`, `.codex` and `.agents` inside it are read-only to sandboxed commands. A Codex agent cannot `git add` or `git commit`. That is consistent with spec H8a/rule 3 (the engine does the checkpoint commit, in the container, outside the Codex sandbox), but the `execute` skill must not tell a Codex worker to commit.
- Network: off inside the sandbox, as §7.2 assumes. Codex's own model calls are made by the Codex process outside the sandbox, so the container egress allowlist (item 7) is still what governs those.

**What the relaxed profile costs.** V7 is Docker's default profile plus an unconditional allow of seven syscalls. Only that whole set was tried; I did not test whether a smaller subset also works, so V7 is a working profile, not a minimal one. `09-userns-risk.sh` (output `results/09-userns-risk.txt`) measures what a process **outside** the Codex sandbox gets under V7, as uid 1001 with no capabilities, `--read-only` rootfs and a read-only mirror mount:

```
control, Docker default seccomp:   unshare -Urm  ->  unshare failed: Operation not permitted
V7 profile:                        unshare -Urm  ->  works; inside it uid=0 and CapEff=000001ffffffffff (all capabilities)
                                   mount -o remount,rw /mirror.git   -> permission denied
                                   mount -o remount,rw /             -> permission denied
                                   write /mirror.git/new, /etc/new   -> Read-only file system
                                   mount tmpfs on /mnt, bind mount over /mirror.git -> allowed, but only inside that private namespace
                                   mirror unchanged as seen from the container
```

So under V7 any process in the container, not just Codex, can become root with a full capability set inside its own user namespace. It still cannot remount the read-only mirror or rootfs, because those mounts belong to the parent namespace. What it does gain is kernel attack surface (user namespaces are a frequent source of kernel privilege-escalation bugs) and the ability to mount private filesystems and bind over paths in its own view.

**Decision for week 1 (recorded from the PR review of this spike): keep Docker's default seccomp profile and run Codex with `-s danger-full-access`.** This is the fallback that spec §7.2 already allows for exactly this case ("if the Codex sandbox does not run in the container, layer 1 becomes container + egress allowlist and only `-s danger-full-access` is allowed, never `--dangerously-bypass-approvals-and-sandbox`"). Reasons: no widening of the kernel attack surface for a feature that was only proven with `codex sandbox`, not end to end; the container, the `--internal` network and the egress allowlist then carry layer 1 for both runners. Consequences the implementer must accept:
- Codex tool commands get the container's network (through the allowlist proxy) instead of the sandbox's "network off", and can write `.git`, `.codex` and `.agents` inside the workspace. H8a, rule 3 and the §7.4 rule 2(e) scan are therefore the only protection for those paths, which is what the spec already assumes.
- Codex must be started with `--ignore-user-config` (the spec already says so). Measured in section 6: on 0.142.4, with `-s danger-full-access` and **without** that flag, the repo's `.codex/config.toml` is loaded and its MCP server command is executed at start-up; with the flag it is not. 0.173.0 refuses to load it unless the project is trusted in `$CODEX_HOME/config.toml`.
- V7 and `make-seccomp.py` (pinned by sha256) stay in this directory as the known-good alternative if a later week wants `workspace-write`; adopting it would be a new owner decision with the table above as input.

Not verified: `codex exec -s workspace-write` end to end, because a tool call only happens after a model response and that needs a key. `codex sandbox -P :workspace` runs the same kind of Linux sandbox; that it is the same code path as `exec` is an inference. Also not verified: AppArmor-enforcing Linux hosts (OrbStack's kernel has none active here); there `docker-default` AppArmor blocks `mount` as well and `apparmor=unconfined` would be needed on top of V7.

## 5. Claude `--bare` + `apiKeyHelper` + `--strict-mcp-config --mcp-config`

Scripts: `06-claude-bare.sh`, `06-claude-bare-inner.sh`, `mock-api.mjs`, `mock-mcp.mjs`. Output: `results/06-claude-bare-{pinned,host}.txt`. The container has `--network none`; `ANTHROPIC_BASE_URL` points at a mock inside it that records the request and answers 400. No model is called and no real key is used.

```
-- negative control: --bare, no env key, no helper
exit=1 out: Not logged in · Please run /login
-- claude -p hi --bare --settings kiln-settings.json(apiKeyHelper) --strict-mcp-config --mcp-config kiln-mcp.json --append-system-prompt KM_APPENDED_PROMPT
apiKeyHelper executed:             YES
helper's key sent as x-api-key:    3 request(s)
Kiln --mcp-config server spawned:  YES
repo .mcp.json server spawned:     NO (expect NO)
MCP tool in model request:         3 request(s)   (mcp__pw__ping)
--append-system-prompt in request: 3 request(s)
repo CLAUDE.md in request:         0 request(s) (expect 0)
```

Identical on 2.1.332 and 2.1.335. **Verdict: PASS up to authentication.** `--bare` ignores the repo's `CLAUDE.md` and `.mcp.json`, takes its key only from `apiKeyHelper` in `--settings`, loads MCP from `--mcp-config`, and `--append-system-prompt` reaches the request (this is how the spec feeds base `AGENTS.md` to the evaluator).

Not verified: **needs key** — that the API accepts the helper's key and the run completes. **Not verified: Playwright MCP** — `@playwright/mcp` is not an approved package and a browser download was out of scope; a stand-in stdio MCP server proved the `--mcp-config` plumbing instead, not Playwright itself. W1-10's key-free smoke test can reuse `mock-api.mjs`.

## 6. Files each CLI loads from the repo vs `AGENT_INSTRUCTION_GLOBS`

Scripts: `05-instruction-inventory.sh` (eager loading), `08-lazy-load.sh` (loading after a tool call), `inventory-inner.sh`, `lazy-inner.sh`, `make-fixture.mjs`, `analyze.mjs`, `mock-api.mjs`, `mock-lazy.mjs`. Output: `results/05-instruction-inventory-{pinned,host}.txt`, `results/08-lazy-load-{pinned,host}.txt`.

Method: no key, no model. Each CLI is pointed at a local mock endpoint in a `--network none` container. A fixture repo has a uniquely marked file at about 55 candidate paths (and in the parent directory of the repo, and in nested `pkg/` and `pkg/sub/`), then the CLI runs and the recorded requests are searched for the markers. Hooks and MCP servers carry no text, so they are detected by what they do (touching a file). Two mocks are used:
- `mock-api.mjs` always answers 400, so the model never calls a tool. It sees only what is loaded **at start-up**. This is what the first round of this report used, and it **misses everything loaded lazily** (found in review).
- `mock-lazy.mjs` streams one tool call (Claude: `Read` of `pkg/sub/target.txt`; Codex: a shell `cat` with workdir `pkg/sub`) and then ends the turn. Files present in the second request but absent from the first were loaded lazily. For Claude it was run with `--permission-mode dontAsk --allowedTools Read`.

**This inventory is not complete.** It covers the fixture's paths only, for one prompt and one tool, so it can only confirm that a path is loaded, never that a path is safe. Other tools, other cwd's, other prompts, `--add-dir`, plugins and features turned on by settings could load more. Treat the list below as a floor for `AGENT_INSTRUCTION_GLOBS`, and keep the guard broad.

Eager results are identical on the pinned and host versions of both CLIs except one: with `-s danger-full-access` and no `--ignore-user-config`, **0.142.4 loads the repo's `.codex/config.toml` (its MCP command ran) and 0.173.0 does not**: it prints `Untrusted project-local configuration is disabled. Run codex exec --trust …` and loads nothing from `.codex/config.toml`. With the project trusted in `$CODEX_HOME/config.toml` both load it. With `--ignore-user-config` neither does.

Spec globs: `**/AGENTS*.md`, `**/CLAUDE*.md`, `**/.claude/**`, `**/.codex/**`, `**/.agents/**`, `**/.mcp.json`.

**Claude Code (2.1.332 and 2.1.335), default flags, cwd = repo root:**

| Loaded | Covered by a glob? |
|---|---|
| `CLAUDE.md`, `CLAUDE.local.md`, `.claude/CLAUDE.md` | yes |
| `.claude/rules/*.md`, `.claude/skills/*/SKILL.md`, `.claude/commands/*.md`, `.claude/agents/*.md` | yes |
| `.claude/settings.json`, `.claude/settings.local.json` (their `SessionStart` hooks ran) | yes |
| `.mcp.json` (its server was spawned) | yes |
| `docs/imported-by-claude-md.md`, pulled in by `@docs/imported-by-claude-md.md` inside `CLAUDE.md` | **no: gap 1** |
| `../CLAUDE.md`, the **parent directory of the repo** | **no: gap 2** (outside the repo; see below) |

**Lazy loading (Claude, cwd = repo root, after one `Read` of `pkg/sub/target.txt`; identical on 2.1.332 and 2.1.335):** these appear only in the second request:

| Loaded only after the tool call | Covered by a glob? |
|---|---|
| `pkg/CLAUDE.md`, `pkg/sub/CLAUDE.md`, `pkg/sub/.claude/CLAUDE.md`, `pkg/sub/CLAUDE.local.md` | yes |
| `pkg/.claude/rules/nr.md`, `pkg/sub/.claude/rules/nrs.md` | yes |
| `.claude/rules/paths-sub.md`, a rule with `paths: ["pkg/sub/**"]` (the control rule with `paths: ["other/**"]` never loaded) | yes |
| `pkg/.claude/skills/ns1/SKILL.md`, `pkg/sub/.claude/skills/ss1/SKILL.md` | yes |
| `pkg/sub/imported-by-nested-claude-md.md`, via `@imported-by-nested-claude-md.md` in `pkg/sub/CLAUDE.md` | **no** |
| `docs/imported-by-pkg-claude-md.md`, via `@../docs/imported-by-pkg-claude-md.md` in `pkg/CLAUDE.md` | **no** |

With `--setting-sources user` and with `--bare`: nothing loads, neither at start-up nor lazily. With `--setting-sources project`: the same lazy set minus the `*.local.*` files. Not loaded lazily by Claude in this test: nested `.claude/agents/*` and `.claude/commands/*` under `pkg/` (they did load when the cwd itself was `pkg/sub`, see below).

**Lazy loading (Codex 0.142.4, `-s danger-full-access`, shell `cat` with workdir `pkg/sub`):** nothing new in the second request. `pkg/AGENTS.md`, `pkg/sub/AGENTS.md` and the nested `.agents/skills` were **not** loaded by running a command in the subfolder; Codex only read `AGENTS.md` files on the path from the git root to its start cwd. **Not verified on 0.173.0:** its request carries no `tools` array (request keys: `model, stream, input, tool_choice, parallel_tool_calls, reasoning, store, include, prompt_cache_key, text, client_metadata`), so `mock-lazy.mjs` could not make it call a tool; whether 0.173.0 loads subfolder `AGENTS.md` lazily is unknown.

Loaded files that fall **outside** `AGENT_INSTRUCTION_GLOBS` in all runs: only the three `@import` targets above and `../CLAUDE.md` above the repo root (outside the repo, so a glob over the repo cannot match it). Everything else that loaded matches a glob.

From a nested cwd (`pkg/sub`) it also loads `pkg/CLAUDE.md`, `pkg/sub/CLAUDE.md`, `pkg/sub/.claude/CLAUDE.md`, `pkg/sub/CLAUDE.local.md`, and nested `.claude/{rules,skills,commands,agents}` of every directory from the cwd up. Observed oddity, not explained: in the nested run the root `.claude/settings.json` hook did not fire although `settings.local.json` and `.mcp.json` did; repeated, same result.

Not loaded by Claude: `AGENTS.md`, `AGENTS.override.md`, lowercase `claude.md`/`agents.md` (Linux is case-sensitive), `CLAUDE.private.md`, `GEMINI.md`, `CODEX.md`, `.cursorrules`, `.cursor/rules`, `.github/copilot-instructions.md`, `.codex/**`, `.agents/**`, `README.md`.

**Claude flags the spec uses (this is the important result):**

| Flags | Repo context that still loads |
|---|---|
| `--setting-sources user` | **nothing**: no `CLAUDE.md` (also not the parent's), no rules, skills, commands, agents, no `.mcp.json`, no settings hooks |
| `--setting-sources user --strict-mcp-config --mcp-config <empty>` (spec §10 worker flags) | nothing |
| `--setting-sources project` | everything except the `*.local.*` files |
| `--strict-mcp-config --mcp-config <empty>` alone | everything except `.mcp.json` |
| `--bare` | nothing |
| `--setting-sources user` with files in the container HOME | `~/.claude/CLAUDE.md`, `~/.claude/rules/*.md`, `~/.claude/skills/*/SKILL.md` **do** load |

So the spec's reason for `--setting-sources user` ("to not load repo settings") also removes the repo's `CLAUDE.md` and project skills from Claude workers. That may be what the design wants (it closes gaps 1 and 2 for Claude), but §10 does not say it and W1-14 must plan for it: Kiln's skills and instructions have to come through `$HOME/.claude/` of the image/tmpfs, or through `--append-system-prompt`.

**Codex (0.142.4 and 0.173.0):**

| Loaded | Covered? |
|---|---|
| `AGENTS.md` per directory from the git root down to the cwd; **`AGENTS.override.md` replaces `AGENTS.md` in the same directory** (with both present only the override loaded) | yes |
| `.agents/skills/*/SKILL.md` at the root and in every directory down to the cwd | yes |
| `.codex/skills/*/SKILL.md` | yes |
| `$CODEX_HOME/AGENTS.md`, `$CODEX_HOME/skills/*/SKILL.md`, also with `--ignore-user-config` (that flag only skips `config.toml`) | n/a (HOME) |
| `.codex/config.toml` (its MCP server was spawned) when the project is trusted in `$CODEX_HOME/config.toml` (both versions), **or, on 0.142.4 only, whenever `-s danger-full-access` is used without `--ignore-user-config`**. Not loaded with `--ignore-user-config`, nor in the default sandbox modes. Passing `-c projects."<path>".trust_level="trusted"` on the command line did not enable it (also not when passed without a shell `eval`) | yes |

Not loaded by Codex: `CLAUDE.md`, `.claude/**`, `.mcp.json`, `agents.md`, `.codex/AGENTS.md`, `CODEX.md`, `.codex/prompts/*`, and **`AGENTS.md` above the git root** (the parent-directory file was ignored). `.codex/hooks.json` did not fire even with `features.codex_hooks=true` and trust: inconclusive. `.codex/rules/*.rules` and Claude output styles do not appear in the model request, so this method cannot say whether they load: **not verified**.

**Gaps in `AGENT_INSTRUCTION_GLOBS` found:**
1. `@import` in `CLAUDE.md` loads any file, anywhere in the tree. A guarded `CLAUDE.md` that imports `docs/arch.md` makes `docs/arch.md` an unguarded instruction channel: an agent edits it in run N and run N+1 loads it. Fix either by forbidding `@` imports in guarded `CLAUDE*.md` (a `kiln doctor` check), by adding resolved import targets to the restore set, or by not loading `CLAUDE.md` at all in workers (see the flag table).
2. Claude walks up past the repo root and loads `../CLAUDE.md`. If the clone lives in a subdirectory of a writable volume (`/work/ws` with the volume at `/work`), `/work/CLAUDE.md` is agent-writable, outside git, and outside the "scan the workspace tree" of rule 2(e). Make the clone the root of the volume, or scan the ancestors too. Codex stops at the git root, so it is not affected.
3. `.codex/config.toml` is an execution path (MCP servers) when the project is trusted, and on 0.142.4 also under plain `-s danger-full-access`. It is covered by `**/.codex/**`, but only if workers always run with `--ignore-user-config` and the image never writes a `trust_level` for the workspace into `$CODEX_HOME/config.toml`. Pin both with a test, per Codex version.

Everything else that loaded is inside the six globs. The globs also cover candidates that neither CLI loaded (lowercase names are not matched on a case-sensitive filesystem anyway). That is a statement about the fixture's paths, not a proof of completeness (see the warning above). The three gaps are version-independent except for the `danger-full-access` trust behaviour in gap 3.

## 7. Egress allowlist for the slot network

Script: `04-egress.sh`, proxy `proxy.mjs` (about 40 lines of `node:net`, no packages). Output: `results/04-egress.txt`.

Mechanism: the slot network is created `--internal` (no gateway, no route out). A proxy container sits on the slot network (alias `proxy`) and on a normal bridge. It accepts only `CONNECT host:port` for an exact allowlist, resolves the name itself and refuses loopback, private and link-local targets, and logs each decision. The runner gets `HTTPS_PROXY`/`HTTP_PROXY` pointing at it. The runner has no default route and one network.

```
runner networks:  slot ip=192.168.155.3 gw=invalid IP        (no gateway)
proxy  networks:  out  ip=192.168.156.2 gw=192.168.156.1,  slot ip=192.168.155.2
```

All 18 checks passed: the first three rows are the allowed direction, the rest the blocked direction.

| Check | Result |
|---|---|
| `curl https://registry.npmjs.org/typescript` via proxy (real TLS) | HTTP 200 |
| `npm view typescript version`, `pnpm view yaml version` via proxy env | returned a version |
| `https://example.org`, `https://api.github.com` via proxy | `CONNECT tunnel failed, response 403` |
| allowlisted host on the wrong port (`registry.npmjs.org:80`) | 403 |
| plain HTTP through the proxy (non-CONNECT) | 405 |
| allowlisted name that resolves to loopback (`localhost:443`) | 403, log: `resolves only to private ::1,127.0.0.1` |
| `git ls-remote https://github.com/...` via proxy (not allowlisted) | `CONNECT tunnel failed` |
| **ignoring proxy variables**: `curl --noproxy '*' https://registry.npmjs.org` (an allowlisted host) | `Could not resolve host` |
| **ignoring proxy variables**: `net.connect` to 1.1.1.1:443 and to 8.8.8.8:53 | refused / unreachable |
| DNS: `getent hosts registry.npmjs.org`; a resolver pointed at 1.1.1.1 over UDP 53 | both fail (no DNS exfil path) |
| `host.docker.internal` | does not resolve |
| **the Mac itself by IPv4** (`07-egress-host-reach.sh`: own labelled listener published only on `127.0.0.1` and the Mac's LAN IP, never `0.0.0.0`): `0.250.250.254` (what `host.docker.internal` resolves to) and the LAN IP `192.168.0.15` | from a plain bridge container both **connect** (control); from the `--internal` runner both fail `ENETUNREACH`. **Proven for these two addresses only.** |
| the bridge gateway `192.168.215.1` | **unproven**: the control is also refused (the listener is not published there, by design), so the runner's failure means nothing |
| the Mac by IPv6 (OrbStack ULA `fd07:…::fe`, `fd07:…::1`) | **unproven**: the control fails too (`ENETUNREACH`). The runner has no IPv6 address or route, which is the only evidence |
| ICMP (ping) | **unproven**: no `ping` in the image and no raw-socket capability under `--cap-drop ALL`, so neither runner nor control can test it |
| default gateway (`ip route`) | none |
| other slot's container by IP (`192.168.158.2:22`) and by name | unreachable / unresolvable (separate `--internal` network) |
| control: same image on a plain bridge, no proxy | HTTP 200 (so the failures are the network's doing) |

Do the CLIs honour the proxy? With fake keys and a proxy that refuses everything but npm, the script now prints the proxy log per CLI. `claude -p hi` made 35 `CONNECT api.anthropic.com:443` attempts and nothing else. `codex exec hi` made 37 `CONNECT api.openai.com:443`, 2 `chatgpt.com:443` (ChatGPT login auth), and one each of `github.com:443` and `api.github.com:443`. Nothing left the machine. Both respect `HTTPS_PROXY`. Attribution of the GitHub hosts: the totals in the log (2 of each) include one of each from my own `curl https://api.github.com` and `git ls-remote https://github.com/...` checks; the per-CLI section shows that **Codex made the other one of each itself** (Claude made none). They are not needed to reach the model and are not on the allowlist. The first round of this report called these attempts "unattributed", and the review said they came from my own checks; neither was fully right.

**Verdict: PASS** for TCP and DNS by name and for the Mac's two proven IPv4 addresses; IPv6 and ICMP not proven. Allowlist for a real slot: `api.anthropic.com:443`, `api.openai.com:443` (and `chatgpt.com:443` only if ChatGPT-login auth is used), `registry.npmjs.org:443`, plus per-project registries.

Consequence for the proxy: the proxy container sits on a normal bridge and therefore **can** reach the Mac (the control above). It refuses it only because it is allowlist-by-name and rejects private, loopback and `0.0.0.0/8` resolutions (`0.250.250.254` is in that range). Keep that check in the real proxy, and never put a host name that resolves to the Mac on the allowlist.

Limits, stated plainly: the proxy decides on the CONNECT target, not on what is inside the TLS tunnel, so an allowlisted host that accepts arbitrary uploads is an exfiltration channel (§7.4 "Giới hạn đã biết" already accepts the registry case). ICMP, IPv6 and the bridge gateway are unproven (rows above); the evidence for them is only that the runner has no default route and no IPv6 address.

---

## What the spec should say (spec not edited)

1. §7.4 spike item `git clone --no-local`: keep the `/etc/gitconfig` mechanism and the sentence about `-c safe.directory`; add that OrbStack bind mounts present the mirror as owned by the caller, so the failure only appears with a real foreign owner (Linux, Colima, volume-held mirror). Environment-variable config (`GIT_CONFIG_COUNT`) does not work either.
2. §7.4 spike item Codex sandbox and §7.2 Codex row: replace "if the sandbox does not run in the container" by the measured fact: it does not run under Docker's default seccomp profile and runs under a profile that additionally allows `unshare/setns/clone/clone3/mount/umount2/pivot_root`, without extra capabilities. Add that inside `workspace-write` the workspace `.git`, `.codex` and `.agents` are read-only, so a Codex worker cannot commit; the engine's checkpoint commit is the only commit path. Record the week-1 decision (default seccomp, `-s danger-full-access`) and that `workspace-write` needs the relaxed profile, with the cost measured in section 4.
3. §10 Claude worker flags: state that `--setting-sources user` also stops the repo's `CLAUDE.md`, rules, skills, commands, agents and `.mcp.json` from loading, and say where Kiln's skills and instructions come from instead (container `$HOME/.claude/`, which does load under that flag).
4. §7.3 `AGENT_INSTRUCTION_GLOBS` paragraph: add the three gaps (`@import` targets including nested ones, ancestors of the repo root for Claude, trust-gated and version-dependent `.codex/config.toml`), say that Claude loads nested `CLAUDE.md`, rules (including `paths:` rules) and skills lazily after a tool touches a subdirectory while Codex 0.142.4 does not, and note Codex precedence (`AGENTS.override.md` over `AGENTS.md` per directory, git root as the upper bound).
5. §10 version line: "Claude Code 2.1.332, codex-cli 0.142.4" is not what the host has (2.1.335, 0.173.0). Results were identical except for Codex's handling of project-local `.codex/config.toml` under `danger-full-access`, so pin deliberately, update the line, and re-run these scripts when the pin moves.
6. §7.4 egress: name the mechanism that worked (`--internal` network plus a single allowlisting CONNECT proxy on that network) and the minimum allowlist hosts above.

## What W1-06, W1-10 and W1-14 must do because of this

**W1-06 (workspace/container)**
- Create the slot as: `--internal` network, named volumes (not bind mounts) for workspace and caches, runner `--cap-drop ALL --security-opt no-new-privileges --read-only` with tmpfs HOME and `/tmp`, uid 1001 with `/work` pre-owned in the image. Budget seconds, not milliseconds: 0.2 to 0.3 s (runner only) and 1.4 to 2.2 s (with Postgres ready) on a busy machine, up to 10 s with a DB when the machine is saturated.
- Put `[safe] directory = /mirror.git` in the image's `/etc/gitconfig`; mount `mirror.git` `:ro`; clone with `--no-local` and the hardening flags (`-c core.hooksPath=/dev/null -c core.fsmonitor=false`, `--no-verify`); read bundles with `docker exec` without `-t` and validate with `git bundle list-heads` and `verify` on the host before `fetch`.
- Egress: one proxy per slot on the slot network, allowlist by exact `host:port`, refuse private resolutions, inject `HTTPS_PROXY`/`HTTP_PROXY` explicitly, never rely on the proxy variables for isolation (the `--internal` network is the enforcement).
- Make the clone the root of the writable volume, or extend the §7.4 rule 2(e) scan to ancestor directories (gap 2).
- Week 1: every container uses Docker's default seccomp profile; no custom profile. Do not write `trust_level` for the workspace into the image's `$CODEX_HOME/config.toml`.
- Do not put `ping`-style raw-socket tooling in the image and keep `--cap-drop ALL`.

**W1-10 (AgentRunner)**
- Do not assume `-s workspace-write` works in a default container: it fails with `bwrap: No permissions to create a new namespace`. Treat that string as an environment failure with a clear message, not as an agent failure.
- Week 1 decision: Codex runs `-s danger-full-access` in a default-seccomp container, always with `--ignore-user-config` (without it the repo's `.codex/config.toml` is loaded under danger-full-access and its MCP command runs). Never `--dangerously-bypass-approvals-and-sandbox`.
- Do not rely on Codex to commit even so: under `workspace-write` it cannot write `.git`, and the engine owns checkpoint commits. If a later week adopts `workspace-write`, `codex sandbox -P :workspace -- <cmd>` (not `-C`) is the key-free smoke test of the sandbox.
- Claude evaluator: `--bare --settings <file with apiKeyHelper> --strict-mcp-config --mcp-config <file> --append-system-prompt` is proven up to authentication; `mock-api.mjs` plus a `--network none` container is a key-free way to assert what a run sends.
- Claude worker with `--setting-sources user` sees none of the repo's `CLAUDE.md`/skills; Codex still sees `AGENTS.md` and `.agents/skills`. The two runners therefore get different repo context; the brief must carry what Claude would otherwise miss.
- Both CLIs honour `HTTPS_PROXY`; a stalled run behind a denying proxy shows as dozens of retries (35 and 37 in 40 s), so the stall/timeout logic must not treat that as progress.

**W1-14 (skills and settings)**
- Ship the `execute` and `plan` skills for Claude in `$HOME/.claude/skills` of the container (loads under `--setting-sources user`), and for Codex in `$CODEX_HOME/skills` (loads under `--ignore-user-config`); repo-level copies are either not loaded (Claude) or an unguarded drift risk.
- The `execute` skill must not instruct a Codex worker to `git add`/`commit`; the engine commits.
- Forbid `@` imports in guarded `CLAUDE*.md`, or list import targets as guarded (gap 1); add a test that pins the loaded-file inventory above to `AGENT_INSTRUCTION_GLOBS` (fixture in `make-fixture.mjs`).
- Codex precedence: a stray `AGENTS.override.md` hides `AGENTS.md` in its directory; the glob already guards it, keep it.
- Keep `.claude/settings*.json`, `.mcp.json`, `.codex/**` in the guardrail set: all of them are execution paths (hooks, MCP spawn) when loaded.

## Reproducing

```
export SPIKE_ID=spike-$(openssl rand -hex 4)
cd docs/spikes/container
./00-build.sh                                   # pinned + host images, labelled
IMAGE=kiln-spike:pinned-$SPIKE_ID LOAD=0 ./01-slot-timing.sh   # and LOAD=8; writes nothing itself, redirect to results/
./run-all.sh                                    # 02, 03, 04, 05, 06, 07, 08, 09, 10 in order, output to results/
source lib.sh && cleanup_images                 # images only; containers, volumes, networks are removed by each script's trap
```

## Cleanup evidence (end of the second round)

```
for each id in spike-ca959560 (second round), spike-b22e79ab (first round), spike-0badc0de (interrupt test):
  docker ps -a / docker volume ls / docker network ls / docker image ls --filter label=kiln.test=<id>   -> 0 / 0 / 0 / 0
  (the images of spike-ca959560 were removed with docker image rm of the ids found by that label)
$ docker ps -> 11 containers, all supabase_*_wedding-invite-platform, untouched
```

One difference from the start of the spike: `serene_kalam`, a container with a random name and no `kiln.test` label that was running at the start, is no longer present (not running, not stopped). Every removal this spike did selects by `kiln.test=<id>` label, so this was not a spike removal; it looks like a short-lived `--rm` container of another project that finished, but I cannot prove that.

Interrupt test (`results/trap-proof-interrupted-01.txt`, `results/10-cleanup-guards.txt`): `01-slot-timing.sh` was started with its own id, SIGINT was sent while the Postgres slot loop was running (containers, volumes and a network with that label existed), the script exited with status 130 after printing `[trap] cleaning label …`, and the label then matched nothing. `lib.sh` refuses an empty or malformed `SPIKE_ID`, and `cleanup_mine` refuses an empty label.

Pulled (not built) official images `node:24-bookworm-slim` and `postgres:17-alpine` carry no label and were left in place. Left behind on disk, outside Docker: a few bytes in `/tmp/fxtest-m.json` and `/tmp/fxtest-*/` from a fixture smoke test (my attempt to delete them was denied by the permission system), and `.pnpm-store/` in the worktree (untracked, not committed).
