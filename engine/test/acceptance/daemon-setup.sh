#!/bin/sh
# `commands.setup` that plants only a daemon: no instruction file, nothing long, so that only the engine's kill can remove it.
[ "$HOME" = /tmp/kiln-setup-home ] || exit 0
nohup sleep 4003 > /dev/null 2>&1 &
sleep 1
up=dead
for f in /proc/[0-9]*/cmdline; do
  if tr '\0' ' ' < "$f" 2>/dev/null | grep -q "sleep 400[3]"; then up=alive; fi
done
mkdir -p probe
echo "$up" >> probe/setup-daemon-started.txt
exit 0
