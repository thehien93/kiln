#!/usr/bin/env bash
# Item 1: slot create/destroy time and dependency install on a volume vs host bind mount.
# Usage: SPIKE_ID=spike-xxxx IMAGE=kiln-spike:pinned-spike-xxxx ./01-slot-timing.sh
set -u
. "$(dirname "$0")/lib.sh"
IMAGE="${IMAGE:?}"
RUNS="${RUNS:-5}"
REPS="${REPS:-5}"
# LOAD=<n> starts n CPU-burning labelled containers for the whole run, to show how timings move on a busy machine.
LOAD="${LOAD:-0}"
for i in $(seq 1 "$LOAD"); do docker run -d --label "$LABEL" --name "kiln-load-$SPIKE_ID-$i" "$IMAGE" sh -c 'while :; do :; done' >/dev/null; done
echo "condition: LOAD=$LOAD busy containers, host load average before: $(uptime | sed 's/.*load averages*: //')"
SLOT="kiln-slot-$SPIKE_ID"

echo "== slot create/destroy (network + volume + runner container), $RUNS runs"
for i in $(seq 1 "$RUNS"); do
  s=$(now_ms)
  docker network create --internal --label "$LABEL" "$SLOT-net" >/dev/null
  docker volume create --label "$LABEL" "$SLOT-ws" >/dev/null
  docker run -d --label "$LABEL" --name "$SLOT-runner" --network "$SLOT-net" -v "$SLOT-ws:/work" \
    --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp --tmpfs /home/kiln \
    "$IMAGE" sleep 600 >/dev/null
  m=$(now_ms)
  docker exec "$SLOT-runner" true
  r=$(now_ms)
  docker rm -f -v "$SLOT-runner" >/dev/null
  docker volume rm "$SLOT-ws" >/dev/null
  docker network rm "$SLOT-net" >/dev/null
  e=$(now_ms)
  echo "run $i: create=$((m-s))ms first-exec=$((r-m))ms destroy=$((e-r))ms"
done

echo "== full slot incl. a Postgres service container (postgres:17-alpine, official image), $RUNS runs: create -> pg_isready -> destroy"
docker pull -q postgres:17-alpine >/dev/null
for i in $(seq 1 "$RUNS"); do
  s=$(now_ms)
  docker network create --internal --label "$LABEL" "$SLOT-net" >/dev/null
  docker volume create --label "$LABEL" "$SLOT-ws" >/dev/null
  docker volume create --label "$LABEL" "$SLOT-db" >/dev/null
  docker run -d --label "$LABEL" --name "$SLOT-db" --network "$SLOT-net" --network-alias db -v "$SLOT-db:/var/lib/postgresql/data" \
    -e POSTGRES_PASSWORD=slot-local-only postgres:17-alpine >/dev/null
  docker run -d --label "$LABEL" --name "$SLOT-runner" --network "$SLOT-net" -v "$SLOT-ws:/work" \
    --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp --tmpfs /home/kiln "$IMAGE" sleep 600 >/dev/null
  m=$(now_ms)
  until docker exec "$SLOT-db" pg_isready -q -U postgres 2>/dev/null; do sleep 0.1; done
  # pg_isready can pass during initdb's temporary server: wait for the final one by a real query
  until docker exec "$SLOT-db" psql -U postgres -tAc 'select 1' >/dev/null 2>&1; do sleep 0.1; done
  r=$(now_ms)
  docker rm -f -v "$SLOT-runner" "$SLOT-db" >/dev/null
  docker volume rm "$SLOT-ws" "$SLOT-db" >/dev/null
  docker network rm "$SLOT-net" >/dev/null
  e=$(now_ms)
  echo "run $i: create=$((m-s))ms db-ready-after=$((r-m))ms destroy=$((e-r))ms"
done

echo "== dependency install, frozen lockfile (typescript, yaml, ajv, @types/node, eslint, vitest, prettier), $REPS reps each, interleaved"
docker volume create --label "$LABEL" "$SLOT-ws" >/dev/null
docker volume create --label "$LABEL" "$SLOT-store" >/dev/null
mkdir -p "$SCRIPT_DIR/.tmp-bind" && BIND="$(mktemp -d "$SCRIPT_DIR/.tmp-bind/ws.XXXXXX")"
on_exit_add "$SCRIPT_DIR/.tmp-bind"
PKG='{"name":"dep-probe","private":true,"type":"module","dependencies":{"yaml":"2.8.1","ajv":"8.17.1"},"devDependencies":{"typescript":"5.9.3","@types/node":"24.9.1","eslint":"9.38.0","vitest":"3.2.4","prettier":"3.6.2"}}'

run_in() { # run_in <mountflag> <script>
  docker run --rm --label "$LABEL" --user 1001 -e HOME=/tmp/h -e XDG_CACHE_HOME=/work/.cache \
    -v "$1" -w /work "$IMAGE" sh -c "$2"
}
# Generate the lockfile on the volume, then time clean installs.
run_in "$SLOT-ws:/work" "echo '$PKG' > package.json && pnpm install --lockfile-only >/dev/null 2>&1; ls pnpm-lock.yaml" || { echo "lockfile gen failed"; }
docker run --rm --label "$LABEL" -v "$SLOT-ws:/src:ro" -v "$BIND:/work" --user root "$IMAGE" sh -c 'cp /src/package.json /src/pnpm-lock.yaml /work/ && chown -R 1001 /work'
for rep in $(seq 1 "$REPS"); do
  for target in "volume:$SLOT-ws:/work" "bind:$BIND:/work"; do
    kind="${target%%:*}"; mnt="${target#*:}"
    run_in "$mnt" 'rm -rf node_modules .pnpm-store .cache /tmp/h'
    s=$(now_ms)
    out=$(run_in "$mnt" 'mkdir -p /tmp/h; pnpm install --frozen-lockfile --ignore-scripts --store-dir /work/.pnpm-store >/tmp/install.log 2>&1; echo rc=$?; find node_modules -type f | wc -l' | tr '\n' ' ')
    e=$(now_ms)
    echo "rep $rep $kind cold (empty store+modules): $((e-s))ms  $out"
    run_in "$mnt" 'rm -rf node_modules'
    s=$(now_ms)
    run_in "$mnt" 'mkdir -p /tmp/h; pnpm install --frozen-lockfile --ignore-scripts --store-dir /work/.pnpm-store >/dev/null 2>&1'
    e=$(now_ms)
    echo "rep $rep $kind warm (store hot, modules empty): $((e-s))ms"
  done
done
echo "== tsc --version smoke (node_modules usable on volume)"
run_in "$SLOT-ws:/work" 'node node_modules/typescript/bin/tsc --version'
echo "host load average after: $(uptime | sed 's/.*load averages*: //')"
echo "== cleanup"
cleanup_mine
list_mine
