#!/usr/bin/env bash
# Items 2 and 3: clone --no-local from a read-only mirror.git owned by another uid, and bundle over stdout.
# Also I2 (mirror not writable) and spec §7.4 rule 3 (git flags neutralise hooks/fsmonitor in a hostile .git/config).
# Usage: SPIKE_ID=spike-xxxx IMAGE=kiln-spike:pinned-spike-xxxx ./02-git-mirror-bundle.sh
set -u
. "$(dirname "$0")/lib.sh"
IMAGE="${IMAGE:?}"
BASE="$SCRIPT_DIR/.tmp-git"
rm -rf "$BASE"; mkdir -p "$BASE"
on_exit_add "$BASE"
GIT="git -c user.name=spike -c user.email=spike@example.invalid"
C="kiln-git-$SPIKE_ID"; VOL="$C-ws"
docker volume create --label "$LABEL" "$VOL" >/dev/null

echo "== host: build src repo, engine.git (host-owned), mirror.git (host-owned)"
$GIT init -q -b main "$BASE/src"
for n in 1 2 3; do echo "line $n" > "$BASE/src/f$n.txt"; $GIT -C "$BASE/src" add . ; $GIT -C "$BASE/src" commit -q -m "c$n"; done
git clone -q --mirror "$BASE/src" "$BASE/mirror.git"
git clone -q --mirror "$BASE/src" "$BASE/engine.git"
BASE_SHA=$(git -C "$BASE/engine.git" rev-parse main)
echo "host uid=$(id -u) mirror owner uid=$(stat -f %u "$BASE/mirror.git") base=$BASE_SHA"
mirror_sum() (
  cd "$BASE/mirror.git" || exit 1
  find . -type f -exec shasum {} + | sort | shasum | cut -c1-16; find . | wc -l
)
BEFORE=$(mirror_sum | tr '\n' ' '); echo "mirror fingerprint before: $BEFORE"

# runner: uid 1001 (image default), mirror ro, volume rw, nothing else
docker run -d --label "$LABEL" --name "$C" --cap-drop ALL --security-opt no-new-privileges \
  -v "$BASE/mirror.git:/mirror.git:ro" -v "$VOL:/work" "$IMAGE" sleep 900 >/dev/null
X="docker exec $C"

echo; echo "== A. who owns the mirror inside the container, and mount flags"
$X sh -c 'id -u; stat -c "owner uid=%u mode=%a" /mirror.git; grep " /mirror.git " /proc/mounts; cat /etc/gitconfig'

echo; echo "== B. clone --no-local with safe.directory in /etc/gitconfig (the spec mechanism)"
$X git clone --no-local /mirror.git /work/ws; echo "rc=$?"
$X git -C /work/ws log --oneline

echo; echo "== C. negative controls: without /etc/gitconfig the clone must fail, and -c safe.directory must not rescue it"
$X env GIT_CONFIG_NOSYSTEM=1 git clone --no-local /mirror.git /work/neg1; echo "rc=$? (expect non-zero)"
$X env GIT_CONFIG_NOSYSTEM=1 git -c safe.directory=/mirror.git clone --no-local /mirror.git /work/neg2; echo "rc=$? (expect non-zero)"
$X env GIT_CONFIG_NOSYSTEM=1 git -c safe.directory=/mirror.git -c uploadpack.packObjectsHook=true clone --no-local /mirror.git /work/neg3 >/dev/null 2>&1; echo "rc=$? (expect non-zero)"

echo; echo "== C2. OrbStack remaps bind-mount ownership to the caller (see A), so C proves nothing there. Repeat with a mirror whose owner is really another uid (copied into a volume, chown 501, mounted ro)"
MV="$C-mirror"; docker volume create --label "$LABEL" "$MV" >/dev/null
docker run --rm --label "$LABEL" --user 0 -v "$BASE/mirror.git:/src:ro" -v "$MV:/m" "$IMAGE" sh -c 'cp -a /src/. /m/ && chown -R 501:501 /m'
R="docker run --rm --label $LABEL --user 1001 -e HOME=/tmp -v $MV:/mirror.git:ro"
$R "$IMAGE" stat -c 'owner uid=%u' /mirror.git
echo "-- with /etc/gitconfig safe.directory (image default):"; $R "$IMAGE" git clone -q --no-local /mirror.git /tmp/ok; echo "rc=$? (expect 0)"
echo "-- without system config:"; $R -e GIT_CONFIG_NOSYSTEM=1 "$IMAGE" git clone --no-local /mirror.git /tmp/n1; echo "rc=$? (expect non-zero)"
echo "-- without system config, -c safe.directory on the clone command line:"; $R -e GIT_CONFIG_NOSYSTEM=1 "$IMAGE" git -c safe.directory=/mirror.git clone --no-local /mirror.git /tmp/n2; echo "rc=$? (expect non-zero)"
echo "-- without system config, safe.directory via env GIT_CONFIG_COUNT (alternative to /etc/gitconfig):"; $R -e GIT_CONFIG_NOSYSTEM=1 -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e GIT_CONFIG_VALUE_0=/mirror.git "$IMAGE" git clone -q --no-local /mirror.git /tmp/n3; echo "rc=$?"

echo; echo "== D. I2: nothing in the container can write mirror.git (as uid 1001 and as root)"
$X sh -c 'touch /mirror.git/x'; echo "touch rc=$? (expect non-zero)"
$X git --git-dir=/mirror.git update-ref refs/heads/evil HEAD; echo "update-ref rc=$? (expect non-zero)"
$X git -C /work/ws push /mirror.git HEAD:refs/heads/evil; echo "push rc=$? (expect non-zero)"
docker exec -u 0 --privileged=false "$C" sh -c 'touch /mirror.git/x'; echo "root touch rc=$? (expect non-zero)"
AFTER=$(mirror_sum | tr '\n' ' '); echo "mirror fingerprint after:  $AFTER"
[ "$BEFORE" = "$AFTER" ] && echo "RESULT mirror unchanged: PASS" || echo "RESULT mirror unchanged: FAIL"

echo; echo "== E. hostile .git/config: hook + fsmonitor must not run with the spec's flags; control proves they would run otherwise"
$X sh -c 'mkdir -p /work/ws/.git/hooks && printf "#!/bin/sh\ntouch /tmp/hook-ran\n" > /work/ws/.git/hooks/post-commit && chmod +x /work/ws/.git/hooks/post-commit && printf "#!/bin/sh\ntouch /tmp/fsm-ran\n" > /tmp/fsm.sh && chmod +x /tmp/fsm.sh && git -C /work/ws config core.fsmonitor /tmp/fsm.sh'
W='--git-dir=/work/ws/.git --work-tree=/work/ws'
GC='-c user.name=spike -c user.email=spike@example.invalid'
$X sh -c "echo a > /work/ws/a.txt; git $W $GC add a.txt; git $W $GC commit -q -m control; ls /tmp/hook-ran /tmp/fsm-ran 2>&1"
echo "(above: control, markers should exist)"
$X rm -f /tmp/hook-ran /tmp/fsm-ran
$X sh -c "echo b > /work/ws/b.txt; git $W -c core.hooksPath=/dev/null -c core.fsmonitor=false $GC add b.txt; git $W -c core.hooksPath=/dev/null -c core.fsmonitor=false $GC commit -q --no-verify -m hardened; git $W -c core.hooksPath=/dev/null -c core.fsmonitor=false status --short >/dev/null; ls /tmp/hook-ran /tmp/fsm-ran 2>&1; true"
echo "(above: hardened, both should be 'No such file')"
$X sh -c "git -C /work/ws config --unset core.fsmonitor"

echo; echo "== F. bundle over stdout: runner uid 1001 -> host uid $(id -u), fetch into engine.git"
$X sh -c "git $W $GC checkout -q -b kiln/t1 && echo c > /work/ws/c.txt && git $W $GC add c.txt && git $W $GC commit -q -m task"
HEAD_SHA=$($X git $W rev-parse kiln/t1)
docker exec "$C" git $W -c core.hooksPath=/dev/null bundle create - kiln/t1 "^$BASE_SHA" > "$BASE/t1.bundle" 2>"$BASE/bundle.err"; echo "bundle rc=$? bytes=$(wc -c < "$BASE/t1.bundle")"; cat "$BASE/bundle.err"
git -C "$BASE/engine.git" bundle verify "$BASE/t1.bundle" 2>&1 | tail -2
git bundle list-heads "$BASE/t1.bundle"
git -C "$BASE/engine.git" fetch -q "$BASE/t1.bundle" 'refs/heads/kiln/t1:refs/heads/kiln/t1'; echo "fetch rc=$?"
[ "$(git -C "$BASE/engine.git" rev-parse kiln/t1)" = "$HEAD_SHA" ] && echo "RESULT bundle round trip: PASS ($HEAD_SHA)" || echo "RESULT bundle round trip: FAIL"
git -C "$BASE/engine.git" merge-base --is-ancestor "$BASE_SHA" kiln/t1 && echo "I8 ancestry check on host: descendant of delivered SHA"

echo; echo "== G. second, different runner uid (2002) does the same against the same ro mirror, binary-safe over docker exec"
docker run --rm --label "$LABEL" --user 2002 -e HOME=/tmp -v "$BASE/mirror.git:/mirror.git:ro" "$IMAGE" sh -c \
  "git clone -q --no-local /mirror.git /tmp/ws2 || exit 1
  cd /tmp/ws2 || exit 1
  head -c 300000 /dev/urandom > blob.bin && git -c user.name=s -c user.email=s@x add blob.bin && git -c user.name=s -c user.email=s@x commit -q -m big && git bundle create - HEAD ^$BASE_SHA" > "$BASE/t2.bundle"; echo "uid2002 bundle rc=$? bytes=$(wc -c < "$BASE/t2.bundle")"
git -C "$BASE/engine.git" bundle verify "$BASE/t2.bundle" 2>&1 | tail -1
git -C "$BASE/engine.git" fetch -q "$BASE/t2.bundle" 'HEAD:refs/heads/kiln/t2'; echo "fetch rc=$?"
echo "== H. foreign ref in a bundle is visible to the host (I8 check input): list-heads shows names"
$X sh -c "git $W $GC branch evil-ref kiln/t1; git $W bundle create - kiln/t1 evil-ref ^$BASE_SHA" > "$BASE/t3.bundle"; git bundle list-heads "$BASE/t3.bundle"

echo; echo "== cleanup"
cleanup_mine
list_mine
