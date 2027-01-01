#!/usr/bin/env bash
# Does Craft Stack ask about the Brain task in this conversation? Prints craft=yes or craft=no.
# Usage: craft-asks.sh <repo-dir>
# The conversation is CLAUDE_CODE_SESSION_ID (a subagent sees its parent's). The rule and the
# folders searched are in local-hooks/_craft_brain_ask.py; the shell's own folder is searched too.
# No session id (other hosts), no python3 or no helper: craft=no. Read-only. Always exits 0.
dir="$(cd "${1:-.}" 2>/dev/null && pwd)" || dir=""
here="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)"
reader="$here/../../../../local-hooks/_craft_brain_ask.py"
# An installed copy of the plugin has no local-hooks beside it: use the linked one.
[ -r "$reader" ] || reader="${HOME:-}/.claude/local-hooks/_craft_brain_ask.py"
answer=no
if [ -n "${CLAUDE_CODE_SESSION_ID:-}" ] && [ -r "$reader" ] &&
   python3 -I -B "$reader" --session "$CLAUDE_CODE_SESSION_ID" "$dir" "$PWD" >/dev/null 2>&1; then
  answer=yes
fi
echo "craft=$answer"
exit 0
