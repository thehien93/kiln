#!/usr/bin/env bash
# Item 6: which repo paths does each CLI auto-load? No key and no model: the CLI is pointed at a local mock endpoint
# (network none) that records the request, and every candidate file carries a unique marker we look for in it.
# Effect-type files (hooks, MCP servers) are detected by what they do. Usage: SPIKE_ID=... VERSION=pinned|host ./05-instruction-inventory.sh
set -u
. "$(dirname "$0")/lib.sh"
VERSION="${VERSION:?pinned|host}"
IMAGE="kiln-spike:$VERSION-$SPIKE_ID"
echo "image: $IMAGE  claude=$(docker run --rm --label "$LABEL" "$IMAGE" claude --version)  codex=$(docker run --rm --label "$LABEL" "$IMAGE" codex --version)"
SCEN=("claude default root" "claude default sub" "claude spec root" "claude spec sub" "claude bare root"
      "claude ssuser root" "claude ssproject root" "claude strict root" "claude default sub"
      "codex default root" "codex default sub" "codex spec root" "codex spec sub"
      "codex noov root" "codex noov sub" "codex trusted root" "codex trusted sub" "codex spectrusted sub" "codex trustcfg root" "claude ssuserhome root" "codex spechome root" "codex dfa root" "codex dfaspec root" "codex rdonly root")
[ -n "${ONLY:-}" ] && SCEN=("$ONLY")
for s in "${SCEN[@]}"; do
  echo; echo "=== $s"
  docker run --rm --label "$LABEL" --user 1001 --network none --cap-drop ALL --security-opt no-new-privileges \
    -v "$SCRIPT_DIR:/spike:ro" "$IMAGE" sh /spike/inventory-inner.sh $s
done
echo; echo "== cleanup"; cleanup_mine; list_mine
