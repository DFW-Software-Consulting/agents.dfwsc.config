#!/usr/bin/env bash
# Domain hook router entry: hook-router.sh <Event> --budget <seconds>
# Runs the hooks under domains/<domain>/<Event>/ whose domain matches the repo the
# call is about (see _hook_router.py and domains/README.md). Register it once per
# event in the user settings; --budget is the registered timeout in seconds.
# Off: CLAUDE_HOOK_ROUTER=off, or touch ~/.claude/hook-router.off (12h TTL, see
# _gate-common.sh). A router fault is logged to ~/.cache/claude-hooks/hook-router.log
# and exits 0; the router never carries a safety gate.
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
_dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)" || exit 0
_log="${XDG_CACHE_HOME:-${HOME:-/nonexistent}/.cache}/claude-hooks/hook-router.log"
rlog() {  # size-capped like the python side (256 KB, one rotation)
  { mkdir -p "$(dirname "$_log")"
    [ "$(stat -c %s "$_log" 2>/dev/null || echo 0)" -gt 262144 ] && mv -f "$_log" "$_log.1"
    printf '%s sh %s\n' "$(date -u +%FT%TZ)" "$*" >>"$_log"; } 2>/dev/null
  return 0
}
rlog_daily() {  # the off state is logged at most once per day
  local day; day="$(date -u +%F)"
  [ "$(cat "$_log.off-day" 2>/dev/null)" = "$day" ] && return 0
  rlog "$*"; printf '%s' "$day" >"$_log.off-day" 2>/dev/null; return 0
}
off=0
[ "${CLAUDE_HOOK_ROUTER:-on}" = "off" ] && off=1
if [ "$off" -eq 0 ] && [ -n "${HOME:-}" ] && source "$_dir/_gate-common.sh" 2>/dev/null; then
  [ "$(gate_off_file_state_for "${CLAUDE_HOOK_ROUTER_OFF_FILE:-$HOME/.claude/hook-router.off}")" = fresh ] && off=1
fi
if [ "$off" -eq 1 ]; then
  cat >/dev/null 2>&1 || true
  rlog_daily "router off ($*)"; exit 0
fi
if ! command -v python3 >/dev/null 2>&1; then
  cat >/dev/null 2>&1 || true
  rlog "python3 missing ($*)"; exit 0
fi
[ -r "$_dir/_hook_router.py" ] || { cat >/dev/null 2>&1 || true; rlog "_hook_router.py missing"; exit 0; }
exec python3 -I -B "$_dir/_hook_router.py" "$@"
