#!/usr/bin/env bash
# PreToolUse hook (matcher: mcp__.*(send|reply|forward|draft).*|Bash).
# Denies any outbound message that wraps a link in a google.com/url redirect; the
# deny reason tells the model to rewrite each link as its direct destination
# URL and retry. Fails open on unreadable input (empty stdin, malformed JSON,
# no tool_name). Bash is judged only when the command also names a mail sender.
# Escape hatch, only when the user asks: touch ~/.claude/no-google-url-redirect.off
# (good for 12 hours from its last touch, same convention as the other gates).
set -uo pipefail
# Text goes to grep through process substitution, never a pipe: under
# pipefail an early match can read as no match.
payload="$(cat)"

_gate_dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)"
if source "$_gate_dir/_gate-common.sh" 2>/dev/null; then
  [ "$(gate_off_file_state_for "$HOME/.claude/no-google-url-redirect.off")" = "fresh" ] && exit 0
fi

tool="$(printf '%s' "$payload" | jq -r '.tool_name // empty' 2>/dev/null || true)"
input="$(printf '%s' "$payload" | jq -c '.tool_input // {}' 2>/dev/null || echo '{}')"
[ -z "$tool" ] && exit 0

# Any Google domain (google.com, google.co.uk, google.de, ...), with or without
# scheme or www, case-insensitive, plain or percent-encoded slash, then /url.
# googleapis.com and direct URLs do not match.
redirect_re='google\.[a-z]{2,3}(\.[a-z]{2})?(/|%2f)url([^a-z0-9_-]|$)'
has_redirect() { grep -qiE "$redirect_re" < <(printf '%s' "$1" 2>/dev/null); }

# Judge any mcp__ tool whose last name segment (after the final "__") has
# send, reply, forward or draft in it, by scanning its whole tool_input; a call
# with no redirect link (get_draft, list_drafts) passes. Chat send tools are
# judged too. Bash is judged only when the command also names a mail sender.
last="${tool##*__}"
case "$tool" in
  mcp__*)
    case "$(printf '%s' "$last" | tr '[:upper:]' '[:lower:]')" in
      *send*|*reply*|*forward*|*draft*) ;;
      *) exit 0 ;;
    esac
    has_redirect "$input" || exit 0
    ;;
  Bash)
    has_redirect "$input" || exit 0
    cmd="$(printf '%s' "$input" | jq -r '.command // empty' 2>/dev/null || true)"
    grep -qiE 'gmail|sendmail|msmtp|send_email|mutt|mailx' < <(printf '%s' "$cmd" 2>/dev/null) || exit 0
    ;;
  *) exit 0 ;;
esac

jq -n '{
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: "This email wraps a link in a google.com/url redirect. Rewrite every link as its direct destination URL (strip the google.com/url?q= wrapper) and retry. Direct links only, no redirect wrappers."
  }
}'
exit 0
