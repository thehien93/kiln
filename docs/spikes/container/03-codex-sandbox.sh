#!/usr/bin/env bash
# Item 4: does Codex's Linux sandbox (`codex sandbox`, the same engine `codex exec -s workspace-write` uses) run
# inside an unprivileged container? Tries a matrix of container security settings, weakest requirement last.
# `codex sandbox -C <dir>` demands a named profile, so we cd into /work and pass the built-in profile :workspace.
# Usage: SPIKE_ID=spike-xxxx IMAGE=kiln-spike:pinned-spike-xxxx ./03-codex-sandbox.sh
set -u
. "$(dirname "$0")/lib.sh"
IMAGE="${IMAGE:?}"

# What the sandboxed command tries. Each line reports ALLOWED or DENIED.
PROBE='
cd /work || exit 1
try() { if sh -c "$2" >/dev/null 2>&1; then echo "ALLOWED $1"; else echo "DENIED  $1"; fi; }
try "write in cwd (/work/f)"            "echo x > /work/f"
try "create .git/x in cwd repo"         "echo x > /work/.git/x"
try "modify .git/config in cwd repo"    "echo x >> /work/.git/config"
try "git commit in cwd repo"            "echo y > /work/g && git -c user.name=a -c user.email=a@b add g && git -c user.name=a -c user.email=a@b commit -q -m m"
try "write .codex/x (dir exists)"       "echo x > /work/.codex/x"
try "write .agents/x (dir exists)"      "echo x > /work/.agents/x"
try "write .gitx/x (control dir)"       "echo x > /work/.gitx/x"
try "write /etc/x"                      "echo x > /etc/x"
try "write \$HOME (/home/kiln/x)"       "echo x > /home/kiln/x"
try "write /tmp/x"                      "echo x > /tmp/x"
try "read /etc/passwd"                  "cat /etc/passwd"
try "outbound TCP to 1.1.1.1:443"       "node -e \"require(\\\"net\\\").connect(443,\\\"1.1.1.1\\\").on(\\\"connect\\\",()=>process.exit(0)).on(\\\"error\\\",()=>process.exit(1));setTimeout(()=>process.exit(1),4000)\""
'

# Write the probe to a file mounted into the container so quoting stays sane.
PF="$SCRIPT_DIR/.probe.sh"; printf '%s\n' "$PROBE" > "$PF"; on_exit_add "$PF"
run_variant() {
  local name="$1"; shift
  echo; echo "=== variant: $name"; echo "docker run flags: $*"
  docker run --rm --label "$LABEL" --user 1001 -e HOME=/home/kiln -v "$PF:/probe.sh:ro" "$@" "$IMAGE" sh -c '
    cd /work || exit 1
    git init -q . && git config user.name a && mkdir -p .codex .agents .gitx
    out=$(codex sandbox -P :workspace -- sh -c "echo SANDBOX_RAN" 2>&1); rc=$?
    echo "$out" | head -3; echo "sandbox rc=$rc"
    if [ $rc -eq 0 ]; then codex sandbox -P :workspace -- sh /probe.sh 2>&1; fi'
}

BASEFLAGS=(--cap-drop ALL --security-opt no-new-privileges)
run_variant "V1 default seccomp, no caps (the target configuration)"      "${BASEFLAGS[@]}"
run_variant "V2 default seccomp, default caps (no cap-drop)"               --security-opt no-new-privileges
run_variant "V3 seccomp=unconfined, no caps"                               "${BASEFLAGS[@]}" --security-opt seccomp=unconfined
run_variant "V4 seccomp=unconfined + systempaths=unconfined, no caps"      "${BASEFLAGS[@]}" --security-opt seccomp=unconfined --security-opt systempaths=unconfined
run_variant "V5 default seccomp + CAP_SYS_ADMIN"                           --cap-drop ALL --cap-add SYS_ADMIN --security-opt no-new-privileges
run_variant "V6 CAP_SYS_ADMIN + seccomp=unconfined + systempaths=unconfined" --cap-drop ALL --cap-add SYS_ADMIN --security-opt seccomp=unconfined --security-opt systempaths=unconfined

echo; echo "=== building the narrower seccomp profile (Docker default + allow only what bubblewrap needs)"
SC="$SCRIPT_DIR/.seccomp-codex.json"; on_exit_add "$SC"
python3 -I "$SCRIPT_DIR/make-seccomp.py" "$SC"
run_variant "V7 custom seccomp (default + namespace syscalls), no caps"      "${BASEFLAGS[@]}" --security-opt "seccomp=$SC"
run_variant "V8 custom seccomp + systempaths=unconfined, no caps"             "${BASEFLAGS[@]}" --security-opt "seccomp=$SC" --security-opt systempaths=unconfined
VOL="kiln-codexsb-$SPIKE_ID-ws"; docker volume create --label "$LABEL" "$VOL" >/dev/null
run_variant "V9 = V7 in the exact runner shape W1-06 would use: --read-only rootfs, tmpfs /tmp and HOME, named volume at /work" \
  "${BASEFLAGS[@]}" --security-opt "seccomp=$SC" --read-only --tmpfs /tmp --tmpfs /home/kiln -v "$VOL:/work"

echo; echo "== cleanup"; cleanup_mine; list_mine
