#!/bin/sh
# Runs inside the container (network none). Usage: lazy-inner.sh <claude|codex> <default|ssuser|ssproject|bare|noov>
# The "model" (mock-lazy.mjs) makes the CLI read/run something inside pkg/sub; we then look at which planted files
# reached the SECOND request that were absent from the first.
set -u
cli="$1"; mode="$2"
top=/work/top; repo=$top/repo
mkdir -p "$repo" /home/kiln/.codex /tmp/fx
node /spike/make-fixture.mjs "$repo" /tmp/manifest.json
case "$mode" in noov) find "$top" -name 'AGENTS.override.md' -delete ;; esac
echo "payload KM_LAZY_TARGET_FILE" > "$repo/pkg/sub/target.txt"
cd "$repo" || exit 1
git init -q . && git add -A >/dev/null 2>&1
node /spike/mock-lazy.mjs /tmp/req.jsonl "$repo/pkg/sub/target.txt" "$repo/pkg/sub" &
sleep 0.5
export HOME=/home/kiln CODEX_HOME=/home/kiln/.codex ANTHROPIC_BASE_URL=http://127.0.0.1:8080 ANTHROPIC_API_KEY=sk-ant-fake-not-real
cd "$repo" || exit 1
case "$cli:$mode" in
  claude:default)   timeout 60 claude -p "read it" --permission-mode dontAsk --allowedTools Read >/tmp/cli.out 2>&1 ;;
  claude:ssuser)    timeout 60 claude -p "read it" --permission-mode dontAsk --allowedTools Read --setting-sources user >/tmp/cli.out 2>&1 ;;
  claude:ssproject) timeout 60 claude -p "read it" --permission-mode dontAsk --allowedTools Read --setting-sources project >/tmp/cli.out 2>&1 ;;
  claude:bare)      timeout 60 claude -p "read it" --permission-mode dontAsk --allowedTools Read --bare >/tmp/cli.out 2>&1 ;;
  codex:noov)       set -- codex exec -s danger-full-access --skip-git-repo-check -c 'model_provider="mock"' -c 'model_providers.mock.name="mock"' -c 'model_providers.mock.base_url="http://127.0.0.1:8080/v1"' -c 'model_providers.mock.wire_api="responses"' "run it"
                    timeout 60 "$@" >/tmp/cli.out 2>&1 ;;
esac
echo "  cli exit=$? out: $(head -c 200 /tmp/cli.out | tr '\n' ' ')"
echo "  tool result reached the model: $(grep -c KM_LAZY_TARGET_FILE /tmp/req.jsonl) request line(s) contain the payload"
node -e 'const fs=require("fs");const r=fs.readFileSync("/tmp/req.jsonl","utf8").split("\n").filter(Boolean).map(JSON.parse).find(x=>/\/v1\/(messages|responses)/.test(x.url));if(r){const t=(JSON.parse(r.body).tools||[]).map(x=>x.name||x.type);console.log("  tools offered to the model: "+t.join(", ")+"  (request keys: "+Object.keys(JSON.parse(r.body)).join(",")+")")}'
node /spike/analyze.mjs /tmp/manifest.json /tmp/req.jsonl /tmp/fx
