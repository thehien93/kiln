# Shared helpers. Every resource gets the label kiln.test=$SPIKE_ID and is removed by that label only.
# Usage: SPIKE_ID=spike-<8 hex> . lib.sh
SPIKE_ID="${SPIKE_ID:?set SPIKE_ID=spike-<8 hex>}"
case "$SPIKE_ID" in
  spike-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;
  *) echo "refusing: SPIKE_ID must look like spike-<8 hex>, got '$SPIKE_ID'" >&2; exit 1 ;;
esac
LABEL="kiln.test=${SPIKE_ID}"
HERE=$(dirname "${BASH_SOURCE[0]}")
SCRIPT_DIR=$(cd "$HERE" && pwd) || exit 1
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
# Removes containers, volumes and networks carrying our exact label. Never prune. Refuses an empty label, because
# `--filter label=` would match nothing useful and an unfiltered list would match everything.
cleanup_mine() {
  [ -n "${LABEL:-}" ] && [ "$LABEL" != "kiln.test=" ] || { echo "cleanup_mine: empty label, refusing" >&2; return 1; }
  local ids
  ids=$(docker ps -aq --filter "label=$LABEL"); [ -n "$ids" ] && docker rm -f -v $ids >/dev/null
  ids=$(docker volume ls -q --filter "label=$LABEL"); [ -n "$ids" ] && docker volume rm $ids >/dev/null
  ids=$(docker network ls -q --filter "label=$LABEL"); [ -n "$ids" ] && docker network rm $ids >/dev/null
  return 0
}
# Images are kept between scripts (00-build.sh builds them once); remove them explicitly at the very end.
cleanup_images() {
  [ -n "${LABEL:-}" ] && [ "$LABEL" != "kiln.test=" ] || { echo "cleanup_images: empty label, refusing" >&2; return 1; }
  local ids; ids=$(docker image ls -q --filter "label=$LABEL"); [ -n "$ids" ] && docker image rm $ids >/dev/null
  return 0
}
# Temp paths to delete on exit (call on_exit_add <path>...). The trap also runs the label cleanup, so an interrupted
# script (Ctrl-C, kill) does not leave containers, volumes or networks behind.
_EXIT_PATHS=()
on_exit_add() { _EXIT_PATHS+=("$@"); }
_on_exit() {
  local rc=$?; trap - EXIT INT TERM
  [ ${#_EXIT_PATHS[@]} -gt 0 ] && rm -rf "${_EXIT_PATHS[@]}"
  echo "[trap] cleaning label $LABEL (exit status $rc)" >&2
  cleanup_mine
  exit $rc
}
trap _on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
