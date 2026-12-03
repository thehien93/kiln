# Shared helpers. Every resource gets the label kiln.test=$SPIKE_ID and is removed by that label only.
# Usage: SPIKE_ID=spike-<random> . lib.sh
SPIKE_ID="${SPIKE_ID:?set SPIKE_ID=spike-<random>}"
LABEL="kiln.test=${SPIKE_ID}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
now_ms() { python3 -c 'import time;print(int(time.time()*1000))'; }
# timed <name> cmd... : prints "TIME <name> <ms>"
timed() {
  local n="$1"; shift; local s e rc
  s=$(now_ms); "$@" >/dev/null 2>&1; rc=$?; e=$(now_ms)
  echo "TIME $n $((e-s)) ms (rc=$rc)"; return $rc
}
list_mine() {
  echo "--- docker ps -a --filter label=$LABEL"; docker ps -a --filter "label=$LABEL" --format '{{.ID}} {{.Names}}'
  echo "--- docker volume ls --filter label=$LABEL"; docker volume ls --filter "label=$LABEL" --format '{{.Name}}'
  echo "--- docker network ls --filter label=$LABEL"; docker network ls --filter "label=$LABEL" --format '{{.ID}} {{.Name}}'
  echo "--- docker image ls --filter label=$LABEL"; docker image ls --filter "label=$LABEL" --format '{{.Repository}}:{{.Tag}}'
}
# Removes by label only. Never prune.
cleanup_mine() {
  docker ps -aq --filter "label=$LABEL" | xargs -r docker rm -f >/dev/null
  docker volume ls -q --filter "label=$LABEL" | xargs -r docker volume rm >/dev/null
  docker network ls -q --filter "label=$LABEL" | xargs -r docker network rm >/dev/null
}
