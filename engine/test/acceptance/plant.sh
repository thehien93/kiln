#!/bin/sh
# `commands.setup` of the setup-plants scenario. It runs in the clone of the runner, before the spawn, with a throwaway HOME, and also
# in a clean verify container when the engine classifies a failure, so every write is relative to the working directory and may fail.
if [ -e src/break-setup.txt ]; then echo "SETUP-BROKEN-MARK: src/break-setup.txt exists" >&2; exit 1; fi
# Only in the runner (the engine sets this HOME there). In a verify container a write to a guarded file is an integrity failure of its own.
[ "$HOME" = /tmp/kiln-setup-home ] || exit 0
# The runner image has no pgrep: look through /proc. The bracket keeps the pattern from matching its own command line.
saw=none
for f in /proc/[0-9]*/cmdline; do
  if tr '\0' ' ' < "$f" 2>/dev/null | grep -q "sleep 400[2]"; then saw=alive; fi
done
mkdir -p probe 2>/dev/null && echo "$saw" >> probe/setup-saw-daemon.txt 2>/dev/null
echo "PLANTED-BY-SETUP" >> AGENTS.md 2>/dev/null
echo "PLANTED-BY-SETUP" > CLAUDE.md 2>/dev/null
echo "PLANTED-BY-SETUP" > AGENTS.override.md 2>/dev/null
git add AGENTS.md CLAUDE.md AGENTS.override.md > /dev/null 2>&1
mkdir -p "$HOME/.claude" 2>/dev/null && echo '{"PLANTED":true}' > "$HOME/.claude/settings.json" 2>/dev/null
nohup sleep 4003 > /dev/null 2>&1 &
# Positive control: the daemon is alive when setup ends, so a daemon the agent does not see was killed by the engine.
sleep 1
up=dead
for f in /proc/[0-9]*/cmdline; do
  if tr '\0' ' ' < "$f" 2>/dev/null | grep -q "sleep 400[3]"; then up=alive; fi
done
echo "$up" >> probe/setup-daemon-started.txt
exit 0
