#!/usr/bin/env bash
# Item 6, lazy part: context that CLIs load only after a tool call touches a subdirectory. A mock "model" issues one
# tool call (Claude: Read of pkg/sub/target.txt; Codex: shell `cat` with workdir pkg/sub), then we compare request 2
# with request 1. No key, no model. Usage: SPIKE_ID=... VERSION=pinned|host ./08-lazy-load.sh
set -u
. "$(dirname "$0")/lib.sh"
VERSION="${VERSION:?pinned|host}"
IMAGE="kiln-spike:$VERSION-$SPIKE_ID"
echo "image: $IMAGE  claude=$(docker run --rm --label "$LABEL" "$IMAGE" claude --version)  codex=$(docker run --rm --label "$LABEL" "$IMAGE" codex --version)"
SCEN=("claude default" "claude ssuser" "claude ssproject" "claude bare" "codex noov")
[ -n "${ONLY:-}" ] && SCEN=("$ONLY")
for s in "${SCEN[@]}"; do
  echo; echo "=== $s"
  docker run --rm --label "$LABEL" --user 1001 --network none --cap-drop ALL --security-opt no-new-privileges \
    -v "$SCRIPT_DIR:/spike:ro" "$IMAGE" sh /spike/lazy-inner.sh $s
done
echo; echo "== cleanup"; cleanup_mine; list_mine
