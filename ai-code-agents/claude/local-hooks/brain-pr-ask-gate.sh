#!/usr/bin/env bash
# Stop hook: after a pull request was opened in this session, make the MAIN session look for the
# matching Craft Digital Brain task and ask the user whether to update it. Never blocks the push
# or the PR (those already happened); it only adds one follow-up turn, once per PR.
# brain-task-reminder.sh (PostToolUse) leaves a pending marker per successful `gh pr create`
# in ${XDG_CACHE_HOME:-~/.cache}/claude-hooks/brain-pr-ask-<session>-<hash>.marker, also when the
# git-workflow agent ran it. At Stop, for the same session_id, this hook flips each pending marker
# to `asked` (atomic write, before printing) and prints one {"decision":"block","reason":...}
# naming the branch and PR. The next Stop is silent. Nothing is written to the Brain by the hook
# or by the turn it requests until the user says yes (brain-task-sync pr needs confirmed=yes).
# Main session only: payloads with agent_id, stop_hook_active=true, or an event other than Stop
# are ignored. Markers older than 7 days are deleted. Fails open: any error, corrupt marker or
# missing dependency exits 0 silently.
# When Craft Stack asks about the Brain task in this conversation (_craft_brain_ask.py: state file
# brainAsk.push >= 1; searched from the payload cwd and each pending marker's repo), nothing is
# printed and pending markers stay as they are. Where Craft sees no Brain tools, nobody asks.
# Off switch: CLAUDE_BRAIN_PR_ASK=off, or a fresh (under 12 hours old) regular file
# ~/.claude/brain-pr-ask.off (CLAUDE_BRAIN_PR_ASK_OFF_FILE overrides the path).
# Register on Stop.
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
payload="$(cat 2>/dev/null)" || exit 0
[ "${CLAUDE_BRAIN_PR_ASK:-on}" = "off" ] && exit 0
[ -n "${HOME:-}" ] || exit 0
[ -n "$payload" ] || exit 0
command -v python3 >/dev/null 2>&1 || exit 0
_dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)" || exit 0
source "$_dir/_gate-common.sh" 2>/dev/null || exit 0
[ "$(gate_off_file_state_for "${CLAUDE_BRAIN_PR_ASK_OFF_FILE:-$HOME/.claude/brain-pr-ask.off}")" = "fresh" ] && exit 0
[ -r "$_dir/_brain-pr-ask-gate-check.py" ] || exit 0
base="${XDG_CACHE_HOME:-}"; [ -n "$base" ] || base="$HOME/.cache"
printf '%s' "$payload" | BRAIN_PR_ASK_DIR="$base/claude-hooks" python3 -I -B "$_dir/_brain-pr-ask-gate-check.py" 2>/dev/null || true
exit 0
