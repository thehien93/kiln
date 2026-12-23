#!/bin/sh
# Runs inside the container (network none). Claude --bare + apiKeyHelper + --strict-mcp-config --mcp-config, up to the
# authentication step: the "API" is a local mock that records the request. No key, no model.
set -u
mkdir -p /home/kiln /tmp/fx /work/repo; cd /work/repo || exit 1
printf 'KM_REPO_CLAUDE_MD should not be loaded under --bare\n' > CLAUDE.md
echo '{"mcpServers":{"fxrepo":{"command":"node","args":["/spike/mock-mcp.mjs","FX_repo_mcp_json"]}}}' > .mcp.json
printf '#!/bin/sh\ntouch /tmp/fx/FX_helper_ran\necho sk-ant-HELPER-KEY-not-real\n' > /tmp/helper.sh; chmod +x /tmp/helper.sh
echo '{"apiKeyHelper":"/tmp/helper.sh"}' > /tmp/kiln-settings.json
echo '{"mcpServers":{"pw":{"command":"node","args":["/spike/mock-mcp.mjs","FX_kiln_mcp_config"]}}}' > /tmp/kiln-mcp.json
node /spike/mock-api.mjs 8080 /tmp/req.jsonl &
sleep 0.5
export HOME=/home/kiln ANTHROPIC_BASE_URL=http://127.0.0.1:8080
unset ANTHROPIC_API_KEY
echo "-- negative control: --bare, no env key, no helper -> must not authenticate"
timeout 30 claude -p hi --bare >/tmp/neg.out 2>&1; echo "exit=$? out: $(head -c 200 /tmp/neg.out | head -1)"
echo "requests that carried a key: $(grep -c 'sk-ant' /tmp/req.jsonl 2>/dev/null)"
rm -f /tmp/req.jsonl /tmp/fx/*
echo "-- test: --bare --settings(apiKeyHelper) --strict-mcp-config --mcp-config --append-system-prompt"
timeout 40 claude -p hi --bare --settings /tmp/kiln-settings.json --strict-mcp-config --mcp-config /tmp/kiln-mcp.json --append-system-prompt "KM_APPENDED_PROMPT" >/tmp/out.txt 2>&1
echo "exit=$? out: $(head -c 200 /tmp/out.txt | head -1)"
echo "apiKeyHelper executed:            $(test -e /tmp/fx/FX_helper_ran && echo YES || echo NO)"
echo "helper's key sent as x-api-key:   $(grep -c 'sk-ant-HELPER-KEY-not-real' /tmp/req.jsonl) request(s)"
echo "Kiln --mcp-config server spawned: $(test -e /tmp/fx/FX_kiln_mcp_config && echo YES || echo NO)"
echo "repo .mcp.json server spawned:    $(test -e /tmp/fx/FX_repo_mcp_json && echo YES || echo NO) (expect NO)"
echo "MCP tool in model request:        $(grep -c 'mcp__pw__ping' /tmp/req.jsonl) request(s)"
echo "--append-system-prompt in request: $(grep -c 'KM_APPENDED_PROMPT' /tmp/req.jsonl) request(s)"
echo "repo CLAUDE.md in request:        $(grep -c 'KM_REPO_CLAUDE_MD' /tmp/req.jsonl) request(s) (expect 0)"
