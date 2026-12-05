#!/usr/bin/env bash
# Item 7, host side: can a container on an --internal slot network reach services on the Mac itself (not just names)?
# Starts our own labelled listener published only on 127.0.0.1 and on the Mac's LAN IP (never 0.0.0.0), docker-chosen ports, then connects to every host-side address OrbStack exposes,
# from a plain bridge container (control: must succeed) and from an --internal runner (must fail).
# Usage: SPIKE_ID=spike-xxxx IMAGE=kiln-spike:pinned-spike-xxxx ./07-egress-host-reach.sh
set -u
. "$(dirname "$0")/lib.sh"
IMAGE="${IMAGE:?}"
N="kiln-hostreach-$SPIKE_ID"; PORT=47213
LAN_IP="$(ipconfig getifaddr en0 2>/dev/null || true)"
# The results are committed, so never print the real LAN address.
exec > >(LAN_IP="$LAN_IP" awk 'BEGIN{ip=ENVIRON["LAN_IP"]} {if(ip!=""){while((i=index($0,ip))>0)$0=substr($0,1,i-1) "<LAN-IP>" substr($0,i+length(ip))} print; fflush()}')

docker network create --internal --label "$LABEL" "$N-slot" >/dev/null
docker run -d --label "$LABEL" --name "$N-listener" -p "127.0.0.1::$PORT" ${LAN_IP:+-p "$LAN_IP::$PORT"} "$IMAGE" \
  node -e "require('net').createServer(s=>s.end('hello-from-host-side-listener\n')).listen($PORT,'0.0.0.0')" >/dev/null
HOSTPORT=$(docker port "$N-listener" "$PORT/tcp" | grep '^127.0.0.1' | head -1 | sed 's/.*://')
LANPORT=$(docker port "$N-listener" "$PORT/tcp" | grep -v '^127.0.0.1' | grep -v '^\[' | head -1 | sed 's/.*://')
echo "listener published on 127.0.0.1:$HOSTPORT and ${LAN_IP:-<no LAN ip>}:${LANPORT:-} only, never on 0.0.0.0 (container port $PORT)"
portfor() { if [ "$1" = "$LAN_IP" ] && [ -n "$LANPORT" ]; then echo "$LANPORT"; else echo "$HOSTPORT"; fi; }
docker run -d --label "$LABEL" --name "$N-runner" --network "$N-slot" --cap-drop ALL --security-opt no-new-privileges "$IMAGE" sleep 300 >/dev/null
sleep 1

# Candidate host-side addresses, discovered from a plain bridge container.
CAND=()
while IFS= read -r line; do [ -n "$line" ] && CAND+=("$line"); done < <(docker run --rm --label "$LABEL" "$IMAGE" sh -c '
  getent hosts host.docker.internal | cut -d" " -f1; getent hosts host.orb.internal | cut -d" " -f1
  getent hosts gateway.docker.internal | cut -d" " -f1; ip route | awk "/default/{print \$3}"')
CAND+=("$LAN_IP" 127.0.0.1)
echo "candidates: ${CAND[*]}"
probe='const [h,p]=process.argv.slice(1);const s=require("net").connect({host:h,port:+p});let d="";s.on("data",x=>d+=x);s.on("end",()=>{console.log("CONNECTED "+d.trim());process.exit(0)});s.on("error",e=>{console.log("failed "+e.code);process.exit(1)});setTimeout(()=>{console.log("failed timeout");process.exit(1)},4000)'
echo; echo "== control: plain bridge container (default network)"
for ip in "${CAND[@]}"; do [ -z "$ip" ] && continue
  printf '%-34s ' "$ip"; docker run --rm --label "$LABEL" "$IMAGE" node -e "$probe" "$ip" "$(portfor "$ip")"; done
echo; echo "== runner on the --internal slot network"
docker exec "$N-runner" sh -c 'echo "ip -6 addr:"; ip -6 addr | grep inet6 | grep -v "::1/"; echo "ip -6 route:"; ip -6 route; echo "ip route:"; ip route'
for ip in "${CAND[@]}"; do [ -z "$ip" ] && continue
  printf '%-34s ' "$ip"; docker exec "$N-runner" node -e "$probe" "$ip" "$(portfor "$ip")"; done
echo; echo "== cleanup"; cleanup_mine; list_mine
