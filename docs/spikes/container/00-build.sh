#!/usr/bin/env bash
# Builds the two spike images: "pinned" = versions named in spec §10, "host" = versions on the owner's machine.
# Usage: SPIKE_ID=spike-xxxx ./00-build.sh
set -eu
. "$(dirname "$0")/lib.sh"
cd "$SCRIPT_DIR" || exit 1
docker build -q --label "$LABEL" --build-arg CLAUDE_VERSION=2.1.332 --build-arg CODEX_VERSION=0.142.4 -t "kiln-spike:pinned-$SPIKE_ID" .
docker build -q --label "$LABEL" --build-arg CLAUDE_VERSION=2.1.335 --build-arg CODEX_VERSION=0.173.0 -t "kiln-spike:host-$SPIKE_ID" .
