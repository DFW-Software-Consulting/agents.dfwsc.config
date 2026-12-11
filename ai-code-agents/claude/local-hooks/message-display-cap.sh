#!/bin/bash
# MessageDisplay hook: condenses an over-cap assistant reply ON SCREEN before it
# is shown, and tells the user to say "expand" for the full answer. Companion of
# enforce-response-cap.sh (Stop), which can only react after the reply showed.
#
# What Claude Code gives it (docs: code.claude.com/docs/en/hooks#messagedisplay):
# each call carries message_id (stable across a message's batches), index, final
# and delta (the newly completed lines of this batch; the final batch may end
# mid-line or be empty). The reply is returned via
# hookSpecificOutput.displayContent, which replaces only the delta on screen. The
# transcript and what Claude sees keep the original. It cannot block; on hook
# failure the original text shows. Non-interactive runs get one call with the
# whole message (index 0, final true).
#
# Batch handling: the hooks of one message are separate processes, so a small
# per-message state file (under the claude-hooks cache dir, removed at the final
# batch, stale ones swept after a day) keeps: chars seen, chars shown, text held,
# and whether a ``` fence is open. Lines are shown verbatim while they fit in
# cap minus a note reserve. The first line that does not fit starts HOLDING: that
# batch and later ones display nothing (displayContent ""), because the total is
# unknown until the final batch. At the final batch: total <= cap releases the held
# text unchanged; total > cap shows a fence close (if one is open) and the note
# with the real total. The shown part never exceeds the budget, so the whole
# displayed reply stays within the cap.
# Limits: the cut is at a line boundary, not a paragraph boundary (lines already
# shown cannot be taken back); a reply near the cap shows its tail late (held
# until the final batch); an empty displayContent is assumed to render nothing
# (the docs only say that omitting it shows the original).
#
# Same counting and exemptions as the Stop hook: code points, CRLF as one;
# approvals from reply-cap-prompt.sh are READ here and never cleared (the Stop
# hook clears a one-shot); sdk-cli / sdk-ts are exempt. Any error: exit 0 with no
# output, so the original text shows.

input=$(cat)
command -v jq >/dev/null 2>&1 || exit 0
jq -e 'type == "object" and (.delta | type == "string") and (.message_id | type == "string")' >/dev/null 2>&1 <<<"$input" || exit 0

_dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)"
source "$_dir/_reply-cap-common.sh" 2>/dev/null || exit 0

entrypoint="${CLAUDE_CODE_ENTRYPOINT:-}"
if [ -z "$entrypoint" ]; then
  _tp=$(printf '%s' "$input" | jq -r '.transcript_path // empty | strings' 2>/dev/null)
  if [ -n "$_tp" ] && [ -f "$_tp" ]; then
    # Same allow-list rule as enforce-response-cap.sh: a lone sdk-cli / sdk-ts value.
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
[ "$(reply_cap_state "$sid" "$sdir")" = none ] || exit 0   # read only, never clear

mkey="$(reply_cap_key "$(printf '%s' "$input" | jq -r '.message_id')")"
[ -n "$mkey" ] || exit 0
cdir="$(reply_cap_dirs "$sdir" | head -n 1)"
[ -n "$cdir" ] || exit 0
mkdir -p "$cdir" 2>/dev/null || exit 0
sfile="$cdir/msgdisp-$mkey"
find "$cdir" -maxdepth 1 -name 'msgdisp-*' -mmin +1440 -delete 2>/dev/null

state='{"total":0,"shown":0,"fence":false,"holding":false,"held":""}'
[ -f "$sfile" ] && state=$(cat "$sfile" 2>/dev/null)
jq -e 'type == "object"' >/dev/null 2>&1 <<<"$state" || state='{"total":0,"shown":0,"fence":false,"holding":false,"held":""}'

result=$(jq -n --argjson st "$state" --argjson cap "$REPLY_CAP_CHARS" --argjson in "$input" '
  def nl: gsub("\r\n"; "\n");
  def fenceline: test("^[ \t]*```");
  # reserve for "```\n" + the note (note is ~80 chars with a 4-digit total)
  ($cap - 130) as $budget
  | ($in.delta | nl) as $delta
  | [$delta | match("[^\n]*\n|[^\n]+"; "g").string] as $ls
  | reduce $ls[] as $l ($st + {out: ""};
      .total += ($l | length)
      | if .holding then .held += $l
        elif (.shown + ($l | length)) <= $budget then
          .out += $l | .shown += ($l | length)
          | if ($l | fenceline) then .fence = (.fence | not) else . end
        else .holding = true | .held += $l end)
  | . as $s
  | if $in.final == true then
      if $s.total <= $cap then
        {changed: ($s.holding and $in.index != 0), display: ($s.out + $s.held), state: null}
      else
        ( if $s.shown == 0 then ($s.held | .[0:$budget] | rtrimstr("\n")) + "\n" else "" end ) as $first
        | ( "… [Condensed: full reply was \($s.total) characters. Say \"expand\" to see it all.]" ) as $note
        | {changed: true, state: null,
           display: ($s.out + $first + (if $s.fence then "```\n" else "" end) + $note)}
      end
    else
      {changed: $s.holding, display: $s.out,
       state: ($s | del(.out))}
    end
' 2>/dev/null) || exit 0
[ -n "$result" ] || exit 0

if [ "$(jq -r '.state == null' <<<"$result")" = true ]; then
  rm -f "$sfile" 2>/dev/null
else
  jq -c '.state' <<<"$result" >"$sfile" 2>/dev/null || exit 0
fi
[ "$(jq -r '.changed' <<<"$result")" = true ] || exit 0
jq -c '{hookSpecificOutput: {hookEventName: "MessageDisplay", displayContent: .display}}' <<<"$result"
exit 0
