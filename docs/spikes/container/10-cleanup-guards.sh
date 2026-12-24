#!/usr/bin/env bash
# Shows the guards in lib.sh: it refuses a missing or malformed SPIKE_ID, and cleanup_mine refuses an empty label.
# (The interrupt test is manual: run any script, then `pkill -INT -f <script>`; see results/trap-proof-interrupted-01.txt.)
HERE=$(dirname "$0")
cd "$HERE" || exit 1
echo '$ SPIKE_ID= . lib.sh';   SPIKE_ID= bash -c '. ./lib.sh; echo reached' 2>&1; echo "exit=$?"
echo '$ SPIKE_ID=oops . lib.sh'; SPIKE_ID=oops bash -c '. ./lib.sh; echo reached' 2>&1; echo "exit=$?"
echo '$ valid id, then LABEL= ; cleanup_mine'
SPIKE_ID=spike-0badc0de bash -c '. ./lib.sh; LABEL=; cleanup_mine; echo "cleanup_mine rc=$?"; LABEL=kiln.test=; cleanup_mine; echo "cleanup_mine (bare prefix) rc=$?"' 2>&1
