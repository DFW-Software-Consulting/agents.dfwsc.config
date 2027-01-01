#!/usr/bin/env bash
# Payload-driven tests for no-google-url-redirect.sh. Throwaway HOME so the real
# ~/.claude is never read or touched; off-file ages set with touch -d. All
# addresses and URLs here are made up. No network.
# Usage: local-hooks/tests/run-no-google-url-redirect-tests.sh   (set TMPDIR to pick the temp location)
# NO_GOOGLE_URL_HOOK=<script> runs the suite against another copy of the hook.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
hooks="$(cd "$here/.." && pwd)"
hook="${NO_GOOGLE_URL_HOOK:-$hooks/no-google-url-redirect.sh}"
export HOME; HOME="$(mktemp -d)"
trap 'rm -rf "$HOME"' EXIT
mkdir -p "$HOME/.claude"
off="$HOME/.claude/no-google-url-redirect.off"

pass=0; fail=0
# check NAME EXPECT(deny|allow) RAW_STDIN
check() {
  local name="$1" expect="$2" input="$3" out rc got
  out="$(printf '%s' "$input" | bash "$hook" 2>&1)"; rc=$?
  if grep -q '"permissionDecision": *"deny"' <<<"$out"; then got=deny; else got=allow; fi
  if [ "$rc" -eq 0 ] && [ "$got" = "$expect" ]; then
    pass=$((pass + 1)); echo "ok   - $name"
  else
    fail=$((fail + 1)); echo "FAIL - $name (expected $expect, got $got, rc=$rc)"; echo "       output: $out"
  fi
}
# tool_payload TOOL BODY_TEXT [field]: tool_input carries recipient and the field
tool_payload() { jq -nc --arg t "$1" --arg b "$2" --arg f "${3:-body}" '{tool_name:$t,tool_input:({to:"a@example.test",subject:"hi"} + {($f):$b})}'; }
bash_payload() { jq -nc --arg c "$1" '{tool_name:"Bash",tool_input:{command:$c}}'; }

WRAPPED='see https://www.google.com/url?q=https://example.test/page&sa=D for details'
DIRECT='see https://example.test/page for details'

# ---- Gmail-style tools
check "gmail send with wrapped link denied" deny "$(tool_payload mcp__gmail__send_email "$WRAPPED")"
check "gmail draft with wrapped link denied" deny "$(tool_payload mcp__gmail__create_draft "$WRAPPED")"
check "gmail send with direct link allowed" allow "$(tool_payload mcp__gmail__send_email "$DIRECT")"
check "gmail search for a wrapped link allowed (no recipient or body field)" allow \
  "$(jq -nc --arg q 'google.com/url' '{tool_name:"mcp__gmail__search_messages",tool_input:{query:$q}}')"
check "connector-named draft tool with wrapped link denied" deny "$(tool_payload mcp__claude_ai_Gmail__create_draft "$WRAPPED")"
check "connector-named reply tool with wrapped link denied" deny "$(tool_payload mcp__other__reply_to_thread "$WRAPPED")"
check "connector-named draft tool with direct link allowed" allow "$(tool_payload mcp__claude_ai_Gmail__create_draft "$DIRECT")"
check "http (no s) wrapped link denied" deny "$(tool_payload mcp__gmail__send_email 'http://google.com/url?q=https://example.test')"

# ---- tool-name rule: any mcp__ tool whose last segment has send/reply/forward/draft
for t in mcp__nextcloud__nc_mail_send_message mcp__nextcloud__nc_mail_save_draft mcp__claude_ai_Gmail__forward mcp__claude_ai_Gmail__update_draft; do
  check "$t with wrapped link denied" deny "$(tool_payload "$t" "$WRAPPED")"
done
check "chat send tool with wrapped link denied" deny "$(tool_payload mcp__slack__send_message "$WRAPPED")"
check "get_draft with no link allowed" allow "$(jq -nc '{tool_name:"mcp__x__get_draft",tool_input:{id:"123"}}')"
check "direct link in a send tool allowed" allow "$(tool_payload mcp__x__send_message 'see https://example.test/page')"
check "wrapped link only in cc is judged (whole input scanned)" deny \
  "$(jq -nc --arg w "$WRAPPED" '{tool_name:"mcp__x__send_email",tool_input:{to:"a@example.test",cc:$w}}')"

# ---- link spellings
check "uppercase scheme and host denied" deny "$(tool_payload mcp__x__send_email 'HTTPS://WWW.GOOGLE.COM/URL?q=https://example.test')"
check "google.co.uk wrapper denied" deny "$(tool_payload mcp__x__send_email 'https://www.google.co.uk/url?q=https://example.test')"
check "google.com without www or scheme-s denied" deny "$(tool_payload mcp__x__send_email 'http://google.com/url?q=https://example.test')"
check "bare host without scheme denied" deny "$(tool_payload mcp__x__send_email 'google.de/url?q=https://example.test')"
check "percent-encoded slash denied" deny "$(tool_payload mcp__x__send_email 'https://www.google.com%2Furl%3Fq%3Dhttps%3A%2F%2Fexample.test')"
check "lowercase percent-encoded slash denied" deny "$(tool_payload mcp__x__send_email 'https://www.google.com%2furl%3Fq%3Dx')"
check "googleapis.com/url path allowed" allow "$(tool_payload mcp__x__send_email 'https://storage.googleapis.com/url/x')"

# ---- Bash: only email-sending commands are judged
check "Bash mail send with wrapped link denied" deny "$(bash_payload "echo '$WRAPPED' | mailx -s hi a@example.test")"
check "Bash mail send with direct link allowed" allow "$(bash_payload "echo '$DIRECT' | mailx -s hi a@example.test")"
check "Bash non-mail command carrying a wrapped link allowed" allow "$(bash_payload "echo '$WRAPPED' > notes.txt")"
check "Bash curl of a wrapped link allowed" allow "$(bash_payload "curl -s 'https://www.google.com/url?q=https://example.test'")"

# ---- other tools and non-email text
check "other tool with wrapped link allowed" allow "$(jq -nc --arg t "$WRAPPED" '{tool_name:"Write",tool_input:{file_path:"/x/y.md",content:$t}}')"
check "Slack-style send_message with direct link allowed" allow "$(tool_payload mcp__slack__send_message "$DIRECT")"
check "plain text mentioning google.com without /url allowed" allow "$(tool_payload mcp__gmail__send_email 'visit https://www.google.com/maps')"

# ---- fail mode: unreadable input fails open
check "empty stdin allowed" allow ""
check "malformed JSON allowed" allow "{not json"
check "JSON without tool_name allowed" allow '{"tool_input":{"body":"https://google.com/url?q=x"}}'

# ---- off-file (12 hours from last touch)
: > "$off"
check "fresh off-file allows a wrapped link" allow "$(tool_payload mcp__gmail__send_email "$WRAPPED")"
touch -d '11 hours ago' "$off"
check "off-file 11 hours old still allows" allow "$(tool_payload mcp__gmail__send_email "$WRAPPED")"
touch -d '13 hours ago' "$off"
check "expired off-file (13 hours) denies again" deny "$(tool_payload mcp__gmail__send_email "$WRAPPED")"
rm -f "$off"; mkdir "$off"
check "off-file that is a directory does not switch the hook off" deny "$(tool_payload mcp__gmail__send_email "$WRAPPED")"
rmdir "$off"
check "no off-file denies" deny "$(tool_payload mcp__gmail__send_email "$WRAPPED")"

# ---- deny output shape
out="$(printf '%s' "$(tool_payload mcp__gmail__send_email "$WRAPPED")" | bash "$hook" 2>/dev/null)"
if jq -e '.hookSpecificOutput.hookEventName == "PreToolUse" and .hookSpecificOutput.permissionDecision == "deny" and (.hookSpecificOutput.permissionDecisionReason | test("direct"))' >/dev/null 2>&1 <<<"$out"; then
  pass=$((pass + 1)); echo "ok   - deny output names PreToolUse and a reason about direct links"
else fail=$((fail + 1)); echo "FAIL - deny output shape: $out"; fi
# --- long commands are judged like short ones ---
source "$here/_large-input.sh"
large_gate "long input: wrapped link in a mail command denied" deny "bash $hook" "$(bash_payload '')" "echo $WRAPPED | mutt a@example.test"
large_gate "long input: wrapped link in a mail tool denied" deny "bash $hook" '{"tool_name":"mcp__gmail__send_email","tool_input":{}}' "$WRAPPED"
large_gate "long input: direct link allowed" allow "bash $hook" "$(bash_payload '')" "echo https://example.test | mutt a@example.test"
source "$here/_cannot-judge.sh"
timed_gate "2 MB line then a wrapped link denied" deny "$hook" "$PWD" "echo " "x " "; echo $WRAPPED | mutt a@example.test"
timed_gate "2 MB harmless line allowed" allow "$hook" "$PWD" "echo " "x " ""


echo
echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
