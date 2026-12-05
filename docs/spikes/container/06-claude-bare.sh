#!/usr/bin/env bash
# Item 5: Claude --bare + apiKeyHelper + --strict-mcp-config --mcp-config inside a container, up to authentication.
# Usage: SPIKE_ID=... VERSION=pinned|host ./06-claude-bare.sh   (Playwright MCP itself is not installed: see report)
set -u
. "$(dirname "$0")/lib.sh"
IMAGE="kiln-spike:${VERSION:?}-$SPIKE_ID"
echo "image $IMAGE claude=$(docker run --rm --label "$LABEL" "$IMAGE" claude --version)"
docker run --rm --label "$LABEL" "$IMAGE" sh -c 'claude --help | grep -E -- "--bare|--strict-mcp-config|--mcp-config|--settings |--setting-sources|--append-system-prompt " | cut -c1-150'
docker run --rm --label "$LABEL" --user 1001 --network none --cap-drop ALL --security-opt no-new-privileges \
  -v "$SCRIPT_DIR:/spike:ro" "$IMAGE" sh /spike/06-claude-bare-inner.sh
echo "== cleanup"; cleanup_mine; list_mine
