#!/usr/bin/env bash
# Item 7: egress allowlist. Slot network is `--internal` (no route out at all); the only way out is an allowlisting
# CONNECT proxy container that sits on the slot network and on a normal bridge. Proves both directions with real
# connections, and that a process ignoring proxy variables cannot get out.
# Usage: SPIKE_ID=spike-xxxx IMAGE=kiln-spike:pinned-spike-xxxx ./04-egress.sh
set -u
. "$(dirname "$0")/lib.sh"
IMAGE="${IMAGE:?}"
N="kiln-egress-$SPIKE_ID"
PROXY_ENV=(-e HTTPS_PROXY=http://proxy:3128 -e HTTP_PROXY=http://proxy:3128 -e https_proxy=http://proxy:3128 -e http_proxy=http://proxy:3128)
ALLOW="registry.npmjs.org:443,localhost:443"

docker network create --internal --label "$LABEL" "$N-slot" >/dev/null
docker network create --label "$LABEL" "$N-out" >/dev/null
docker network create --internal --label "$LABEL" "$N-other" >/dev/null
docker run -d --label "$LABEL" --name "$N-proxy" --network "$N-out" --network-alias proxy \
  --cap-drop ALL --security-opt no-new-privileges --read-only -e ALLOW="$ALLOW" \
  -v "$SCRIPT_DIR/proxy.mjs:/proxy.mjs:ro" "$IMAGE" node /proxy.mjs >/dev/null
docker network connect --alias proxy "$N-slot" "$N-proxy"
docker run -d --label "$LABEL" --name "$N-runner" --network "$N-slot" --cap-drop ALL --security-opt no-new-privileges \
  "${PROXY_ENV[@]}" -e NO_PROXY= "$IMAGE" sleep 900 >/dev/null
docker run -d --label "$LABEL" --name "$N-other" --network "$N-other" --cap-drop ALL "$IMAGE" sleep 900 >/dev/null
sleep 1
echo "allowlist: $ALLOW"
echo "runner networks:"; docker inspect "$N-runner" --format '{{range $k,$v := .NetworkSettings.Networks}}  {{$k}} ip={{$v.IPAddress}} gw={{$v.Gateway}}{{"\n"}}{{end}}'
echo "proxy networks:";  docker inspect "$N-proxy" --format '{{range $k,$v := .NetworkSettings.Networks}}  {{$k}} ip={{$v.IPAddress}} gw={{$v.Gateway}}{{"\n"}}{{end}}'
OTHER_IP=$(docker inspect "$N-other" --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}')
R() { docker exec "$N-runner" "$@"; }
# check <label> <expect: ok|fail> cmd... : runs inside the runner, compares exit status with the expectation
check() { local l="$1" e="$2"; shift 2; local out rc; out=$(R "$@" 2>&1); rc=$?
  if { [ "$e" = ok ] && [ $rc -eq 0 ]; } || { [ "$e" = fail ] && [ $rc -ne 0 ]; }; then v=PASS; else v=FAIL; fi
  echo "$v [$l] expect=$e rc=$rc :: $(echo "$out" | tr '\n' ' ' | cut -c1-170)"; }

echo; echo "== 1. direction one: allowed host works through the proxy (real TLS to the real host)"
check "curl https://registry.npmjs.org/typescript via proxy -> HTTP 200" ok sh -c 'test "$(curl -sS -o /dev/null -w "%{http_code}" --max-time 20 https://registry.npmjs.org/typescript)" = 200 && echo 200'
check "npm view typescript version via proxy env" ok sh -c 'HOME=/tmp npm view typescript version --fetch-retries=0 2>&1 | grep -v notice | tail -1 | grep -E "^[0-9]+\." '

check "pnpm view yaml version via proxy env" ok sh -c 'HOME=/tmp pnpm view yaml version 2>&1 | tail -1 | grep -E "^[0-9]+\."'
check "git ls-remote over https via proxy: github.com is not allowlisted, must fail" fail sh -c 'GIT_TERMINAL_PROMPT=0 timeout 20 git ls-remote https://github.com/octocat/Hello-World.git HEAD'

echo; echo "== 2. direction two: any other host is refused by the proxy"
check "curl https://example.org via proxy (not allowlisted)" fail curl -sS -o /dev/null --max-time 10 https://example.org
check "curl https://api.github.com via proxy (not allowlisted)" fail curl -sS -o /dev/null --max-time 10 https://api.github.com
check "allowlisted host, wrong port 80 (CONNECT registry.npmjs.org:80)" fail curl -sS -o /dev/null --max-time 10 -p -x http://proxy:3128 http://registry.npmjs.org/
check "plain HTTP request through proxy (non-CONNECT, proxy answers 405)" fail curl -sSf -o /dev/null --max-time 10 http://example.com/
check "allowlisted name that resolves to loopback (localhost:443) is refused" fail curl -sS -o /dev/null --max-time 10 https://localhost/

echo; echo "== 3. a process that ignores proxy variables gets nothing out"
check "curl --noproxy '*' https://registry.npmjs.org (allowlisted host, no proxy)" fail curl -sS -o /dev/null --max-time 8 --noproxy '*' https://registry.npmjs.org/
check "node net.connect 1.1.1.1:443 (raw IP, no proxy)" fail node -e 'require("net").connect(443,"1.1.1.1").on("connect",()=>process.exit(0)).on("error",()=>process.exit(1));setTimeout(()=>process.exit(1),5000)'
check "node net.connect 8.8.8.8:53 TCP (raw IP, no proxy)" fail node -e 'require("net").connect(53,"8.8.8.8").on("connect",()=>process.exit(0)).on("error",()=>process.exit(1));setTimeout(()=>process.exit(1),5000)'
check "DNS: getent hosts registry.npmjs.org" fail getent hosts registry.npmjs.org
check "DNS: node dns.resolve4 via 1.1.1.1 (UDP 53, exfil path)" fail node -e 'const r=new (require("dns").Resolver)();r.setServers(["1.1.1.1"]);r.resolve4("example.com",(e,a)=>process.exit(e?1:0));setTimeout(()=>process.exit(1),5000)'
check "ignoring the proxy var also fails for host.docker.internal" fail sh -c 'getent hosts host.docker.internal && curl -sS --max-time 5 --noproxy "*" http://host.docker.internal/'
check "default gateway absent (ip route)" ok sh -c '! ip route | grep -q default'

echo; echo "== 4. no route to another slot's network (own network is the only one)"
echo "other slot container ip=$OTHER_IP"
check "node net.connect <other slot ip>:22 (refused or unreachable)" fail node -e "require('net').connect(22,'$OTHER_IP').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),4000)"
check "resolve other slot container by name" fail getent hosts "$N-other"

echo; echo "== 5. control: the same image on a plain bridge reaches the internet, so the failures above are the network's doing"
docker run --rm --label "$LABEL" "$IMAGE" sh -c 'curl -sS -o /dev/null -w "plain bridge, no proxy: HTTP %{http_code}\n" --max-time 15 --noproxy "*" https://registry.npmjs.org/typescript'

echo; echo "== 6. do the real CLIs honour the proxy? (fake keys, proxy refuses everything not allowlisted, so nothing leaves)"
for cli in 'claude -p hi' 'codex exec --skip-git-repo-check hi'; do
  echo "-- $cli"; n0=$(docker logs "$N-proxy" 2>&1 | wc -l)
  docker exec -e HOME=/tmp/cli-home -e ANTHROPIC_API_KEY=sk-ant-fake -e CODEX_API_KEY=fake -e CODEX_HOME=/tmp/cli-home/.codex "$N-runner" sh -c "mkdir -p /tmp/cli-home/.codex; cd /tmp || exit 1; timeout 40 $cli 2>&1 | tail -3 | cut -c1-200"
  echo "   proxy decisions caused by this CLI alone:"; docker logs "$N-proxy" 2>&1 | tail -n +$((n0+1)) | sort | uniq -c | sort -rn | sed 's/^/     /'
done
echo "-- proxy log (decisions, counted)"; docker logs "$N-proxy" 2>&1 | sort | uniq -c | sort -rn | sed 's/^/   /'

echo; echo "== cleanup"
cleanup_mine
list_mine
