# Event stream captures

`../claude-2.1.336-*.jsonl` and `../codex-0.173.0-*.jsonl` are real output of those CLI versions, taken against a
local mock API (no model, no real key), then trimmed by `sanitize.mjs`: session and thread ids became numbered
placeholders, machine paths and ports are gone, long lists in Claude's `system/init` event are cut to two entries.
The field structure is unchanged. The runner image pins Claude Code 2.1.335 and Codex 0.173.0; 2.1.336 is what
the capture machine had, and 2.1.332/2.1.335 behaved the same in the container spike.

| Name | Mock mode | What it shows |
|---|---|---|
| `claude-2.1.336-success` | success | `structured_output` handoff, cost, usage |
| `claude-2.1.336-text` | text | success without `structured_output` (handoff in `result`) |
| `claude-2.1.336-budget` | success, `--max-budget-usd` tiny | `error_max_budget_usd`, `terminal_reason: budget_exhausted` |
| `claude-2.1.336-badso` | badso | `error_max_structured_output_retries` |
| `claude-2.1.336-401/404/429/529/err400/ctx` | same name | `api_error_status`, `api_error_type`, `terminal_reason`; `api_retry` events with `error_status` |
| `codex-0.173.0-success/401/404/429/ctx` | same name | `turn.completed` usage; `turn.failed` messages; `Reconnecting... n/m` |

Not captured, so not real: the Codex sandbox failure (`bwrap: No permissions to create a new namespace`), which needs
a container with Docker's default seccomp profile. `runner.process.test.ts` builds that one stream by hand and says so.

## Capture again

Everything runs with an empty HOME and CODEX_HOME, a fake key, and the CLI pointed at the mock on 127.0.0.1.
Do not run it with your real HOME or a real key.

```sh
S=$(mktemp -d); W=$S/work; mkdir $W; H=$S/home; mkdir $H
node claude-mock.mjs 18701 429 $S/req.jsonl &            # modes: success text badso err400 429 529 401 404 ctx
echo "implement the thing" | env -i PATH="$PATH" HOME=$H ANTHROPIC_BASE_URL=http://127.0.0.1:18701 \
  ANTHROPIC_API_KEY=sk-ant-FAKEKEY1234567890abcdef CLAUDE_CODE_MAX_RETRIES=2 \
  claude -p --output-format stream-json --verbose --permission-mode dontAsk --setting-sources user \
  --strict-mcp-config --max-budget-usd 1.0000 --settings settings.json --json-schema="$(cat schema.json)" \
  --model claude-sonnet-4-5 > $S/raw.jsonl                # run from inside $W
node sanitize.mjs $S/raw.jsonl ../claude-<version>-429.jsonl

node codex-mock.mjs 18702 429 $S/creq.jsonl &            # modes: success 401 404 429 ctx
echo "implement the thing" | env -i PATH="$PATH" HOME=$H CODEX_HOME=$H OPENAI_API_KEY=sk-FAKEKEY1234567890abcdef \
  codex exec -C $W -s danger-full-access --skip-git-repo-check --json --output-schema schema.json \
  --ignore-user-config --ignore-rules -m gpt-5 \
  -c 'model_providers.mock={name="mock",base_url="http://127.0.0.1:18702/v1",env_key="OPENAI_API_KEY",wire_api="responses",request_max_retries=2,stream_max_retries=1}' \
  -c model_provider=mock - > $S/craw.jsonl
node sanitize.mjs $S/craw.jsonl ../codex-<version>-429.jsonl
```

After capturing with a new CLI version, name the files with that version and compare the field names with the
parsers in `claude-events.ts` and `codex-events.ts`.
