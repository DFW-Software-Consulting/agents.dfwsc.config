#!/usr/bin/env bash
# Compatibility entry point: old settings keep working until the router is
# registered and this direct entry is removed. The child deduplicates tool IDs
# when old and new settings overlap.
_dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)" || exit 0
child="$_dir/domains/craft/PostToolUse/brain-task-reminder.sh"
[ -r "$child" ] || { cat >/dev/null 2>&1 || true; exit 0; }
exec bash "$child"
