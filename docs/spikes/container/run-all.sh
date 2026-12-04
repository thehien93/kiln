#!/usr/bin/env bash
# Runs every spike script in order and stores the output in results/. Timing (01) is run separately, idle and loaded:
#   LOAD=0 ./01-slot-timing.sh ; LOAD=8 ./01-slot-timing.sh
# Usage: SPIKE_ID=spike-xxxxxxxx ./run-all.sh   (needs ./00-build.sh first)
set -u
. "$(dirname "$0")/lib.sh"
cd "$SCRIPT_DIR" || exit 1
P="kiln-spike:pinned-$SPIKE_ID"
IMAGE=$P ./02-git-mirror-bundle.sh > results/02-git-mirror-bundle.txt 2>&1
for v in pinned host; do IMAGE="kiln-spike:$v-$SPIKE_ID" ./03-codex-sandbox.sh > "results/03-codex-sandbox-$v.txt" 2>&1; done
IMAGE=$P ./04-egress.sh > results/04-egress.txt 2>&1
IMAGE=$P ./07-egress-host-reach.sh > results/07-egress-host-reach.txt 2>&1
IMAGE=$P ./09-userns-risk.sh > results/09-userns-risk.txt 2>&1
for v in pinned host; do
  VERSION=$v ./06-claude-bare.sh > "results/06-claude-bare-$v.txt" 2>&1
  VERSION=$v ./08-lazy-load.sh > "results/08-lazy-load-$v.txt" 2>&1
  VERSION=$v ./05-instruction-inventory.sh > "results/05-instruction-inventory-$v.txt" 2>&1
done
./10-cleanup-guards.sh > results/10-cleanup-guards.txt 2>&1
echo ALLDONE
