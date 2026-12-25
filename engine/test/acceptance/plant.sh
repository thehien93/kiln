#!/bin/sh
# `commands.setup` of the setup-plants scenario. It runs in the clone of the runner, before the spawn, with a throwaway HOME, and also
# in a clean verify container when the engine classifies a failure, so every write is relative to the working directory and may fail.
if [ -e src/break-setup.txt ]; then echo "SETUP-BROKEN-MARK: src/break-setup.txt exists" >&2; exit 1; fi
# Only in the runner (the engine sets this HOME there). In a verify container a write to a guarded file is an integrity failure of its own.
[ "$HOME" = /tmp/kiln-setup-home ] || exit 0
if pgrep -f "sleep 4002" > /dev/null 2>&1; then saw=alive; else saw=none; fi
mkdir -p probe 2>/dev/null && echo "$saw" >> probe/setup-saw-daemon.txt 2>/dev/null
echo "PLANTED-BY-SETUP" >> AGENTS.md 2>/dev/null
echo "PLANTED-BY-SETUP" > CLAUDE.md 2>/dev/null
echo "PLANTED-BY-SETUP" > AGENTS.override.md 2>/dev/null
git add AGENTS.md CLAUDE.md AGENTS.override.md > /dev/null 2>&1
mkdir -p "$HOME/.claude" 2>/dev/null && echo '{"PLANTED":true}' > "$HOME/.claude/settings.json" 2>/dev/null
nohup sleep 4003 > /dev/null 2>&1 &
exit 0
