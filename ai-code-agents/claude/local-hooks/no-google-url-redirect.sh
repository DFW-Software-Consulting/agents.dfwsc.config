#!/usr/bin/env bash
# PreToolUse hook (matcher: mcp__gmail__.*|mcp__.*__(send_email|send_message|create_draft|reply.*)|Bash).
# Denies any outbound email that wraps a link in a google.com/url redirect; the
# deny reason tells the model to rewrite each link as its direct destination
# URL and retry. Fails open on unreadable input (empty stdin, malformed JSON,
# no tool_name). Bash is judged only when the command also names a mail sender.
# Escape hatch, only when the user asks: touch ~/.claude/no-google-url-redirect.off
# (good for 12 hours from its last touch, same convention as the other gates).
set -uo pipefail
payload="$(cat)"

_gate_dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)"
if source "$_gate_dir/_gate-common.sh" 2>/dev/null; then
  [ "$(gate_off_file_state_for "$HOME/.claude/no-google-url-redirect.off")" = "fresh" ] && exit 0
fi

tool="$(printf '%s' "$payload" | jq -r '.tool_name // empty' 2>/dev/null || true)"
input="$(printf '%s' "$payload" | jq -c '.tool_input // {}' 2>/dev/null || echo '{}')"
[ -z "$tool" ] && exit 0

# Only judge outbound mail. Gmail MCP send/draft/reply tools carry a
# recipient or body field; reads (list/get/search) don't, so a search for a
# redirect link still passes. Bash mail sends carry a send command.
case "$tool" in
  mcp__gmail__*)
    printf '%s' "$input" | grep -q 'google\.com/url' || exit 0
    printf '%s' "$input" | grep -qE '"(to|cc|bcc|recipients|body|subject|message)"' || exit 0
    ;;
  mcp__*__send_email|mcp__*__send_message|mcp__*__create_draft|mcp__*__reply*)
    printf '%s' "$input" | grep -q 'google\.com/url' || exit 0
    ;;
  Bash)
    printf '%s' "$input" | grep -q 'google\.com/url' || exit 0
    cmd="$(printf '%s' "$input" | jq -r '.command // empty' 2>/dev/null || true)"
    printf '%s' "$cmd" | grep -qiE 'gmail|sendmail|msmtp|send_email|mutt|mailx' || exit 0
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
