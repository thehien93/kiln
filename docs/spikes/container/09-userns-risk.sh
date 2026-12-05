#!/usr/bin/env bash
# What the relaxed seccomp profile (option A in the report) gives a process that is OUTSIDE the Codex sandbox:
# it can create its own user namespace and is root with a full capability set inside it. Does that let it write the
# read-only mirror or the read-only rootfs? Control: the same commands under Docker's default profile.
# Usage: SPIKE_ID=spike-xxxx IMAGE=kiln-spike:pinned-spike-xxxx ./09-userns-risk.sh
set -u
. "$(dirname "$0")/lib.sh"
IMAGE="${IMAGE:?}"
SC="$SCRIPT_DIR/.seccomp-codex.json"; on_exit_add "$SC"
python3 -I "$SCRIPT_DIR/make-seccomp.py" "$SC" | tail -1
MIRROR="$SCRIPT_DIR/.tmp-mirror"; on_exit_add "$MIRROR"; mkdir -p "$MIRROR"; echo data > "$MIRROR/f"
INNER='
echo "uid=$(id -u) caps before: $(grep CapEff /proc/self/status)"
unshare -Urm sh -c "
  echo \"inside own userns+mountns: uid=\$(id -u) \$(grep CapEff /proc/self/status)\"
  mount -o remount,rw /mirror.git 2>&1 | head -1
  mount -o remount,rw / 2>&1 | head -1
  echo x > /mirror.git/new 2>&1 | head -1
  echo x > /etc/new 2>&1 | head -1
  mount -t tmpfs tmpfs /mnt && echo \"mount tmpfs on /mnt: allowed (private to that namespace)\"
  mount --bind /tmp /mirror.git && echo \"bind mount over /mirror.git inside namespace: allowed, but only that namespace sees it\"
" 2>&1
test -e /mirror.git/new && echo "!! mirror was written" || echo "mirror unchanged from the container side"
'
run() { # run <label> <extra docker flags...>
  local l="$1"; shift
  echo; echo "=== $l"
  docker run --rm --label "$LABEL" --user 1001 --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp \
    -v "$MIRROR:/mirror.git:ro" "$@" "$IMAGE" sh -c "$INNER" 2>&1
}
run "control: Docker default seccomp (unshare must be refused)"
run "relaxed profile (default + namespace syscalls), no caps" --security-opt "seccomp=$SC"
echo; echo "== cleanup"; cleanup_mine; list_mine
