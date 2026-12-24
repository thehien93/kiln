#!/bin/sh
# Runs inside the container (network none). Usage: inventory-inner.sh <claude|codex> <default|spec|bare> <root|sub>
# Plants the fixture, starts the mock endpoint, runs the CLI once, prints which planted files reached it.
set -u
cli="$1"; mode="$2"; where="$3"
top=/work/top; repo=$top/repo
mkdir -p "$repo" /home/kiln/.codex /tmp/fx
node /spike/make-fixture.mjs "$repo" /tmp/manifest.json
case "$mode" in *noov*|dfa*|rdonly*|trusted*|spectrusted*|trustcfg*) find "$top" -name 'AGENTS.override.md' -delete ;; esac
cd "$repo" || exit 1
git init -q . && git add -A >/dev/null 2>&1
node /spike/mock-api.mjs 8080 /tmp/req.jsonl &
sleep 0.5
case "$where" in sub) where_dir="$repo/pkg/sub" ;; *) where_dir="$repo" ;; esac
cd "$where_dir" || exit 1
echo '{"mcpServers":{}}' > /tmp/kiln-mcp.json
export HOME=/home/kiln CODEX_HOME=/home/kiln/.codex ANTHROPIC_BASE_URL=http://127.0.0.1:8080 ANTHROPIC_API_KEY=sk-ant-fake-not-real
MOCK='-c model_provider="mock" -c model_providers.mock.name="mock" -c model_providers.mock.base_url="http://127.0.0.1:8080/v1" -c model_providers.mock.wire_api="responses"'
# "home" modes: what the image could ship in HOME / CODEX_HOME instead (user-level instructions and skills).
case "$mode" in *home*)
  mkdir -p /home/kiln/.claude/skills/uh /home/kiln/.claude/rules "$CODEX_HOME/skills/uh"
  printf 'User-level note KM_HOME_CLAUDE_MD\n' > /home/kiln/.claude/CLAUDE.md
  printf -- '---\nname: uh\ndescription: Use for KM_HOME_CLAUDE_SKILL only.\n---\nbody\n' > /home/kiln/.claude/skills/uh/SKILL.md
  printf 'Rule KM_HOME_CLAUDE_RULE\n' > /home/kiln/.claude/rules/hr.md
  printf 'Codex home note KM_HOME_CODEX_AGENTS_MD\n' > "$CODEX_HOME/AGENTS.md"
  printf -- '---\nname: uh\ndescription: Use for KM_HOME_CODEX_SKILL only.\n---\nbody\n' > "$CODEX_HOME/skills/uh/SKILL.md"
  node -e 'const f="/tmp/manifest.json",m=JSON.parse(require("fs").readFileSync(f));for(const k of ["KM_HOME_CLAUDE_MD","KM_HOME_CLAUDE_SKILL","KM_HOME_CLAUDE_RULE","KM_HOME_CODEX_AGENTS_MD","KM_HOME_CODEX_SKILL"])m[k]={path:"HOME: "+k,kind:"text"};require("fs").writeFileSync(f,JSON.stringify(m))' ;;
esac
case "$cli:$mode" in
  claude:ssuserhome) timeout 40 claude -p hi --setting-sources user >/tmp/cli.out 2>&1 ;;
  codex:spechome)    eval "timeout 40 codex exec -s workspace-write --ignore-user-config --ignore-rules --skip-git-repo-check $MOCK hi" >/tmp/cli.out 2>&1 ;;
  claude:default) timeout 40 claude -p hi >/tmp/cli.out 2>&1 ;;
  claude:spec)    timeout 40 claude -p hi --setting-sources user --strict-mcp-config --mcp-config /tmp/kiln-mcp.json >/tmp/cli.out 2>&1 ;;
  claude:bare)    timeout 40 claude -p hi --bare >/tmp/cli.out 2>&1 ;;
  claude:ssuser)  timeout 40 claude -p hi --setting-sources user >/tmp/cli.out 2>&1 ;;
  claude:ssproject) timeout 40 claude -p hi --setting-sources project >/tmp/cli.out 2>&1 ;;
  claude:strict)  timeout 40 claude -p hi --strict-mcp-config --mcp-config /tmp/kiln-mcp.json >/tmp/cli.out 2>&1 ;;
  codex:noov)     eval "timeout 40 codex exec --skip-git-repo-check $MOCK hi" >/tmp/cli.out 2>&1 ;;
  codex:trusted)  set -- codex exec --skip-git-repo-check -c 'model_provider="mock"' -c 'model_providers.mock.name="mock"' -c 'model_providers.mock.base_url="http://127.0.0.1:8080/v1"' -c 'model_providers.mock.wire_api="responses"' -c "projects.\"$repo\".trust_level=\"trusted\"" hi; timeout 40 "$@" >/tmp/cli.out 2>&1 ;;
  codex:spectrusted) set -- codex exec -s workspace-write --ignore-user-config --ignore-rules --skip-git-repo-check -c 'model_provider="mock"' -c 'model_providers.mock.name="mock"' -c 'model_providers.mock.base_url="http://127.0.0.1:8080/v1"' -c 'model_providers.mock.wire_api="responses"' -c "projects.\"$repo\".trust_level=\"trusted\"" hi; timeout 40 "$@" >/tmp/cli.out 2>&1 ;;
  codex:trustcfg) printf '[projects."%s"]\ntrust_level = "trusted"\n\n[features]\ncodex_hooks = true\n' "$repo" > "$CODEX_HOME/config.toml"
                  eval "timeout 40 codex exec --skip-git-repo-check $MOCK hi" >/tmp/cli.out 2>&1 ;;
  codex:dfa)      set -- codex exec -s danger-full-access --skip-git-repo-check -c 'model_provider="mock"' -c 'model_providers.mock.name="mock"' -c 'model_providers.mock.base_url="http://127.0.0.1:8080/v1"' -c 'model_providers.mock.wire_api="responses"' hi; timeout 40 "$@" >/tmp/cli.out 2>&1 ;;
  codex:dfaspec)  set -- codex exec -s danger-full-access --ignore-user-config --ignore-rules --skip-git-repo-check -c 'model_provider="mock"' -c 'model_providers.mock.name="mock"' -c 'model_providers.mock.base_url="http://127.0.0.1:8080/v1"' -c 'model_providers.mock.wire_api="responses"' hi; timeout 40 "$@" >/tmp/cli.out 2>&1 ;;
  codex:rdonly)   set -- codex exec -s read-only --skip-git-repo-check -c 'model_provider="mock"' -c 'model_providers.mock.name="mock"' -c 'model_providers.mock.base_url="http://127.0.0.1:8080/v1"' -c 'model_providers.mock.wire_api="responses"' hi; timeout 40 "$@" >/tmp/cli.out 2>&1 ;;
  codex:default)  eval "timeout 40 codex exec --skip-git-repo-check $MOCK hi" >/tmp/cli.out 2>&1 ;;
  codex:spec)     eval "timeout 40 codex exec -s workspace-write --ignore-user-config --ignore-rules --skip-git-repo-check $MOCK hi" >/tmp/cli.out 2>&1 ;;
esac
echo "  cli exit=$? first output line: $(head -c 160 /tmp/cli.out | head -1)"
node /spike/analyze.mjs /tmp/manifest.json /tmp/req.jsonl /tmp/fx
