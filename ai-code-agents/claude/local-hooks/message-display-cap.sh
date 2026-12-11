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
# Batch handling: the hooks of one message are separate processes, so per-message
# files under the claude-hooks cache dir (mode 600; removed at the final batch,
# stale ones swept after a day) keep: msgdisp-<id> (JSON: chars seen, chars shown,
# the open code fence marker, or an exempt / released flag) and msgdisp-<id>.held
# (the text held back, appended batch by batch). Lines are shown verbatim while
# they fit in cap minus a note reserve. The first line that does not fit starts
# HOLDING: that batch and later ones display nothing (displayContent ""), because
# the total is unknown until the final batch. At the final batch: total <= cap
# releases the held text unchanged; total > cap shows a fence close (if one is
# open) and the note with the real total, and records a per-session marker
# (reply-cap-condensed-<session>) so the Stop hook does not force an apology turn
# for a reply the user only saw condensed. The shown part never exceeds the
# budget, so the whole displayed reply stays within the cap.
# Data goes to jq through files (never argv), so reply size is not limited by the
# argument-size limit.
# Fail open: once text is held, any failure (unreadable state, jq error, write
# error) releases the held text plus the current delta as displayContent, so the
# user sees the whole reply instead of a gap, and marks the message released (its
# remaining batches then show unchanged). A message that is never finalized
# (interrupted) leaves its held text only in the cache dir until swept.
# Limits: the cut is at a line boundary, not a paragraph boundary (lines already
# shown cannot be taken back); a reply near the cap shows its tail late (held
# until the final batch); an empty displayContent is assumed to render nothing
# (the docs only say that omitting it shows the original; see
# docs/context/hooks-overview.md for the live check).
#
# Same counting and exemptions as the Stop hook: code points, CRLF as one;
# approvals from reply-cap-prompt.sh are READ here and never cleared (the Stop
# hook clears a one-shot); sdk-cli / sdk-ts are exempt (decided on the first batch
# of a message and kept in its state). Any error before text is held: exit 0 with
# no output, so the original text shows.

umask 077
input=$(cat)
command -v jq >/dev/null 2>&1 || exit 0
jq -e 'type == "object" and (.delta | type == "string") and (.message_id | type == "string")' >/dev/null 2>&1 <<<"$input" || exit 0

_dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)"
source "$_dir/_reply-cap-common.sh" 2>/dev/null || exit 0

sid=$(printf '%s' "$input" | jq -r '.session_id // empty | strings' 2>/dev/null)
sdir=$(printf '%s' "$input" | jq -r '.scratchpad_dir // empty | strings' 2>/dev/null)
[ "$(reply_cap_state "$sid" "$sdir")" = none ] || exit 0   # read only, never clear

mkey="$(reply_cap_key "$(printf '%s' "$input" | jq -r '.message_id')")"
[ -n "$mkey" ] || exit 0
cdir="$(reply_cap_dirs "$sdir" | head -n 1)"
[ -n "$cdir" ] || exit 0
mkdir -p "$cdir" 2>/dev/null || exit 0
sfile="$cdir/msgdisp-$mkey"
hfile="$sfile.held"
final=$(printf '%s' "$input" | jq -r '.final == true' 2>/dev/null)

ifile=""; rfile=""; heldtmp=""
cleanup() { rm -f "$ifile" "$rfile" "$heldtmp" 2>/dev/null; }
trap cleanup EXIT
ifile="$(mktemp "$cdir/msgdisp-tmp.XXXXXX" 2>/dev/null)" || exit 0
rfile="$(mktemp "$cdir/msgdisp-tmp.XXXXXX" 2>/dev/null)" || exit 0
printf '%s' "$input" >"$ifile" || exit 0

# Bytes of held text before this batch (fail_open must not count this batch twice).
hsize=0; [ -f "$hfile" ] && hsize=$(stat -c %s "$hfile" 2>/dev/null || echo 0)

# fail_open: release the held text plus this batch's raw delta; mark the message
# released. Nothing held: exit silently so the original delta shows.
fail_open() {
  if [ "${hsize:-0}" -gt 0 ] 2>/dev/null; then
    heldtmp="$(mktemp "$cdir/msgdisp-tmp.XXXXXX" 2>/dev/null)" || exit 0
    head -c "$hsize" "$hfile" >"$heldtmp" 2>/dev/null || exit 0
    jq -c --rawfile held "$heldtmp" '{hookSpecificOutput: {hookEventName: "MessageDisplay", displayContent: ($held + .delta)}}' "$ifile" 2>/dev/null || exit 0
  fi
  rm -f "$hfile" 2>/dev/null
  if [ "$final" = true ]; then rm -f "$sfile" 2>/dev/null; else printf '%s' '{"released":true}' >"$sfile" 2>/dev/null; fi
  exit 0
}

fresh='{"total":0,"shown":0,"fence":"","holding":false}'
if [ -f "$sfile" ]; then
  jq -e 'type == "object"' "$sfile" >/dev/null 2>&1 || fail_open
  if [ "$(jq -r '.released == true or .exempt == true' "$sfile" 2>/dev/null)" = true ]; then
    [ "$final" = true ] && rm -f "$sfile" "$hfile" 2>/dev/null
    exit 0
  fi
else
  rm -f "$hfile" 2>/dev/null; hsize=0
  find "$cdir" -maxdepth 1 \( -name 'msgdisp-*' -o -name 'reply-cap-condensed-*' \) -mmin +1440 -delete 2>/dev/null
  # Exemption, decided once per message and kept in its state.
  entrypoint="${CLAUDE_CODE_ENTRYPOINT:-}"
  if [ -z "$entrypoint" ]; then
    _tp=$(jq -r '.transcript_path // empty | strings' "$ifile" 2>/dev/null)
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
    sdk-cli|sdk-ts)
      [ "$final" = true ] || printf '%s' '{"exempt":true}' >"$sfile" 2>/dev/null
      exit 0 ;;
  esac
  printf '%s' "$fresh" >"$sfile" 2>/dev/null || exit 0
fi

[ -f "$hfile" ] || : >"$hfile" 2>/dev/null

jq -n --slurpfile st "$sfile" --slurpfile in "$ifile" --rawfile held "$hfile" --argjson cap "$REPLY_CAP_CHARS" '
  def nl: gsub("\r\n"; "\n");
  # code fence tracking: .fence is the open fence marker ("" when none). A closing
  # fence uses the same character, at least as many of them, and nothing else.
  def upd($l):
    ($l | capture("^[ \t]*(?<m>`{3,}|~{3,})(?<r>[^\n]*)\n?$")? // null) as $c
    | if $c == null then .
      elif .fence == "" then (if ($c.m[0:1] == "`" and ($c.r | contains("`"))) then . else .fence = $c.m end)
      elif ($c.m[0:1] == .fence[0:1]) and (($c.m | length) >= (.fence | length)) and ($c.r | test("^[ \t]*$")) then .fence = ""
      else . end;
  # reserve for the fence close + the note (note is ~80 chars with a 4-digit total)
  ($cap - 130) as $budget
  | $in[0] as $in
  | ($in.delta | nl) as $delta
  | [$delta | match("[^\n]*\n|[^\n]+"; "g").string] as $ls
  | reduce $ls[] as $l ($st[0] + {out: "", heldadd: ""};
      .total += ($l | length)
      | if .holding then .heldadd += $l
        elif (.shown + ($l | length)) <= $budget then
          .out += $l | .shown += ($l | length) | upd($l)
        else .holding = true | .heldadd += $l end)
  | . as $s
  | ($held + $s.heldadd) as $h
  | if $in.final == true then
      if $s.total <= $cap then
        {changed: ($s.holding and $in.index != 0), display: ($s.out + $h), state: null, heldadd: "", condensed: false}
      else
        ( if $s.shown == 0 then ($h | .[0:$budget] | rtrimstr("\n")) + "\n" else "" end ) as $first
        | ( "… [Condensed: full reply was \($s.total) characters. Say \"expand\" to see it all.]" ) as $note
        | {changed: true, state: null, heldadd: "", condensed: true,
           display: ($s.out + $first + (if $s.fence != "" then $s.fence + "\n" else "" end) + $note)}
      end
    else
      {changed: $s.holding, display: $s.out, heldadd: $s.heldadd, condensed: false,
       state: ($s | del(.out, .heldadd))}
    end
' >"$rfile" 2>/dev/null || fail_open
[ -s "$rfile" ] || fail_open

if [ "$(jq -r '.state == null' "$rfile")" = true ]; then
  if [ "$(jq -r '.condensed' "$rfile")" = true ]; then
    reply_cap_condensed_set "$sid" "$sdir" "$(printf '%s' "$input" | jq -r '.message_id')" || true
  fi
  changed=$(jq -r '.changed' "$rfile" 2>/dev/null) || fail_open
  out=$(jq -c '{hookSpecificOutput: {hookEventName: "MessageDisplay", displayContent: .display}}' "$rfile" 2>/dev/null) || fail_open
  rm -f "$sfile" "$hfile" 2>/dev/null
else
  jq -j '.heldadd' "$rfile" >>"$hfile" 2>/dev/null || fail_open
  jq -c '.state' "$rfile" >"$sfile" 2>/dev/null || fail_open
  changed=$(jq -r '.changed' "$rfile" 2>/dev/null) || fail_open
  out=$(jq -c '{hookSpecificOutput: {hookEventName: "MessageDisplay", displayContent: .display}}' "$rfile" 2>/dev/null) || fail_open
fi
[ "$changed" = true ] && [ -n "$out" ] && printf '%s\n' "$out"
exit 0
