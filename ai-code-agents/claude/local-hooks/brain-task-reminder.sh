#!/usr/bin/env bash
# Moved to domains/craft/PostToolUse/ and run by hook-router.sh. Kept so a stale settings
# entry is harmless: it drains stdin and does nothing.
cat >/dev/null 2>&1 || true
exit 0
