#!/bin/bash
# Stop hook: nags Claude when its last conversational reply exceeded the
# reply cap (1000 chars, see _reply-cap-common.sh and ~/.claude/CLAUDE.md
# "Response length (default cap)").
#
# This hook runs *after* the turn has already been shown, so on its own it can
# only detect an over-cap reply and force one corrective follow-up turn.
# message-display-cap.sh (MessageDisplay) is the companion that condenses an
# over-cap reply on screen as it is displayed; when it did, it leaves a
# per-session marker (reply-cap-condensed-<session>) and this hook stays silent
# for that reply (no apology turn for something the user only saw condensed) and
# clears the marker. Without the marker (display hook not registered, failed, or
# the reply was not condensed) the nag below applies unchanged.
# reply-cap-prompt.sh (UserPromptSubmit) states the cap up front to reduce
# over-cap replies in the first place.
#
# The count is the whole raw reply in Unicode code points (code blocks,
# Markdown, links and newlines included), with CRLF normalized to LF first.
#
# Headless runs are exempt: a session whose entrypoint is exactly "sdk-cli" or
# "sdk-ts" (claude -p and the SDKs) has no reader to apologise to, and the
# forced apology turn would become the job's output. The entrypoint is read from
# CLAUDE_CODE_ENTRYPOINT in the hook's environment, else from the transcript:
# every "entrypoint" value in it must be the same allowed one, so a session that
# began headless and was resumed interactively (mixed values) keeps the cap. An
# allow-list, never "anything but cli": null, numeric, cli, claude-desktop, claude-vscode, a
# missing, unknown, mixed or unreadable value all keep the cap.
#
# Long-reply approvals (written by reply-cap-prompt.sh) are honoured: a one-shot
# approval allows this reply and is removed (also when the reply was short); a
# session-long approval allows and stays until "limit on".

input=$(cat)
command -v jq >/dev/null 2>&1 || exit 0
jq -e 'type == "object"' >/dev/null 2>&1 <<<"$input" || exit 0

# Avoid infinite loops: stop_hook_active is true when Claude Code is already
# continuing because a previous Stop hook blocked this same turn.
active=$(printf '%s' "$input" | jq -r '.stop_hook_active // false' 2>/dev/null)
if [ "$active" = "true" ]; then
  exit 0
fi

_dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)"
if ! source "$_dir/_reply-cap-common.sh" 2>/dev/null; then
  # Shared file unavailable: original behaviour, cap 1000, no approvals.
  REPLY_CAP_CHARS=1000
  reply_cap_state() { echo none; }
  reply_cap_clear() { :; }
  reply_cap_condensed_take() { :; }
fi

entrypoint="${CLAUDE_CODE_ENTRYPOINT:-}"
if [ -z "$entrypoint" ]; then
  _tp=$(printf '%s' "$input" | jq -r '.transcript_path // empty | strings' 2>/dev/null)
  if [ -n "$_tp" ] && [ -f "$_tp" ]; then
    # Every distinct raw value of the key, whatever its type (string, null, number,
    # object...); more than one (or none) is ambiguous: keep the cap. Only a lone
    # quoted string becomes the entrypoint, so null or a number is a non-allowed value.
    _eps=$(grep -oE '"entrypoint"[[:space:]]*:[[:space:]]*[^,}]*' "$_tp" 2>/dev/null | sed -E 's/^"entrypoint"[[:space:]]*:[[:space:]]*//; s/[[:space:]]+$//' | sort -u)
    if [ "$(printf '%s\n' "$_eps" | grep -c .)" -eq 1 ]; then
      case "$_eps" in
        \"sdk-cli\") entrypoint=sdk-cli ;;
        \"sdk-ts\") entrypoint=sdk-ts ;;
      esac
    fi
  fi
fi
case "$entrypoint" in
  sdk-cli|sdk-ts) exit 0 ;;
esac

sid=$(printf '%s' "$input" | jq -r '.session_id // empty | strings' 2>/dev/null)
sdir=$(printf '%s' "$input" | jq -r '.scratchpad_dir // empty | strings' 2>/dev/null)
approval="$(reply_cap_state "$sid" "$sdir")"
[ "$approval" = "oneshot" ] && reply_cap_clear "$sid" "$sdir"
[ "$approval" != "none" ] && exit 0

strip='gsub("\r\n"; "\n") | length'
len=""
if printf '%s' "$input" | jq -e '.last_assistant_message | type == "string"' >/dev/null 2>&1; then
  len=$(printf '%s' "$input" | jq -r ".last_assistant_message | $strip" 2>/dev/null)
else
  transcript=$(printf '%s' "$input" | jq -r '.transcript_path // empty | strings' 2>/dev/null)
  if [ -z "$transcript" ] || [ ! -f "$transcript" ]; then
    exit 0
  fi
  # Only the last 400000 bytes of the transcript; when cut, drop the first (partial) line. Skip
  # lines that do not parse.
  drop=0
  [ "$(stat -c %s "$transcript" 2>/dev/null || echo 0)" -gt 400000 ] && drop=1
  len=$(tail -c 400000 "$transcript" 2>/dev/null | tail -n +$((drop + 1)) | jq -n -R -r "
    [inputs | try fromjson catch empty | select(type==\"object\" and .type==\"assistant\")]
    | last // {}
    | (.message.content // [])
    | if type == \"array\" then . else [] end
    | map(select(type==\"object\" and .type==\"text\") | .text) | join(\"\\n\")
    | $strip
  " 2>/dev/null)
fi

if [ -z "$len" ] || ! [ "$len" -eq "$len" ] 2>/dev/null; then
  exit 0
fi

# One marker per condensed reply: taken (cleared) at every Stop that gets here.
condensed="$(reply_cap_condensed_take "$sid" "$sdir")"

if [ "$len" -gt "$REPLY_CAP_CHARS" ] && [ -z "$condensed" ]; then
  reason="Your last reply ran ${len} characters, over the ${REPLY_CAP_CHARS}-character cap in ~/.claude/CLAUDE.md (the whole reply counts, code blocks included). That reply already displayed and can't be un-shown, but send a short follow-up acknowledging it and keep future replies under the cap unless the user has approved more."
  jq -n --arg reason "$reason" '{"decision":"block","reason":$reason}'
fi
exit 0
