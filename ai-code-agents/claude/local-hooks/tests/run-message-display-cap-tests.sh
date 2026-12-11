#!/usr/bin/env bash
# Payload-driven tests for message-display-cap.sh (MessageDisplay). Temporary
# HOME, so approval markers never touch live files. The hook is fed one
# MessageDisplay payload per batch, the way Claude Code calls it.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
hooks="$(cd "$here/.." && pwd)"
export HOME; HOME="$(mktemp -d)"
trap 'rm -rf "$HOME"' EXIT
unset XDG_CACHE_HOME CLAUDE_CODE_ENTRYPOINT
run="$(date +%s)-$$"
hook="$hooks/message-display-cap.sh"
cap=1000
pass=0; fail=0
ok() { pass=$((pass + 1)); echo "ok   - $1"; }
bad() { fail=$((fail + 1)); echo "FAIL - $1 ${2:-}"; }
filler() { head -c "$1" /dev/zero | tr '\0' 'y'; }
# lines N WIDTH: N lines of WIDTH chars (newline included in the width)
lines() { local i; for ((i = 0; i < $1; i++)); do filler $(($2 - 1)); echo; done; }
# L VAR N WIDTH: VAR = lines N WIDTH keeping the trailing newline ($(...) would strip it)
L() { printf -v "$1" '%s' "$(lines "$2" "$3"; echo .)"; printf -v "$1" '%s' "${!1%.}"; }

# batch MSGID INDEX FINAL DELTA SESSION -> payload
batch() { jq -n --arg m "$1" --argjson i "$2" --arg f "$3" --arg d "$4" --arg s "${5:-s-$run}" \
  '{hook_event_name:"MessageDisplay",session_id:$s,turn_id:"t",message_id:$m,index:$i,final:($f=="true"),delta:$d}'; }
call() { out="$(printf '%s' "$1" | bash "$hook" 2>/dev/null)"; rc=$?; }
# shown MSGID DELTA...: feeds the deltas as consecutive batches; echoes what the screen shows
# (the displayContent when present, else the original delta).
shown() {
  local mid="$1"; shift
  local n=$# i=0 d acc="" disp
  for d in "$@"; do
    local fin=false; [ $((i + 1)) -eq "$n" ] && fin=true
    call "$(batch "$mid" "$i" "$fin" "$d" "${SID:-s-$run}")"
    if [ -n "$out" ]; then disp="$(jq -j '.hookSpecificOutput.displayContent' <<<"$out"; echo .)"; disp="${disp%.}"; else disp="$d"; fi
    acc+="$disp"; i=$((i + 1))
  done
  printf '%s' "$acc"
}
clen() { printf '%s' "$1" | jq -Rs 'gsub("\r\n";"\n")|length'; }
mdir="$HOME/.cache/claude-hooks"
marker() { echo "$mdir/reply-cap-approval-$(printf '%s' "$1" | tr -c 'A-Za-z0-9_-' '_')"; }

# --- short reply: nothing printed, any batch ---
call "$(batch "m1-$run" 0 true "$(filler 500)")"
[ "$rc" -eq 0 ] && [ -z "$out" ] && ok "short reply: no output" || bad "short reply" "rc=$rc out=$out"
call "$(batch "m1b-$run" 0 true "$(filler 1000)")"
[ "$rc" -eq 0 ] && [ -z "$out" ] && ok "exactly at the cap: no output" || bad "at cap" "$out"

# --- long reply in a single call (non-interactive shape) ---
L long 30 50   # 1500 chars, 30 lines
call "$(batch "m2-$run" 0 true "$long")"
if [ "$rc" -eq 0 ] && jq -e '.hookSpecificOutput.hookEventName=="MessageDisplay" and (.hookSpecificOutput.displayContent|type=="string")' <<<"$out" >/dev/null 2>&1; then
  dc="$(jq -j '.hookSpecificOutput.displayContent' <<<"$out")"
  [ "$(clen "$dc")" -le "$cap" ] && ok "long single batch: condensed within the cap ($(clen "$dc"))" || bad "long single batch length" "$(clen "$dc")"
  grep -q 'full reply was 1500 characters' <<<"$dc" && ok "note carries the real length" || bad "note length" "$dc"
  grep -q 'Say "expand"' <<<"$dc" && ok "note tells the user to say expand" || bad "note expand" "$dc"
  case "$dc" in "$(filler 49)"*) ok "keeps the opening" ;; *) bad "opening kept" "$dc" ;; esac
else bad "long single batch" "rc=$rc out=$out"; fi

# --- long reply across several batches ---
L c3 3 50; b=(); for i in $(seq 0 9); do b+=("$c3"); done
# 10 batches x 3 lines x 50 = 1500 chars; final batch delta empty like an interactive newline ending
b+=("")
res="$(shown "m3-$run" "${b[@]}")"
[ "$(clen "$res")" -le "$cap" ] && ok "multi batch: condensed within the cap ($(clen "$res"))" || bad "multi batch length" "$(clen "$res")"
grep -q 'full reply was 1500 characters' <<<"$res" && ok "multi batch: real total in the note" || bad "multi batch note" "$res"
case "$res" in "$(filler 49)"*) ok "multi batch: opening shown" ;; *) bad "multi batch opening" ;; esac
[ -z "$(ls "$mdir" 2>/dev/null | grep msgdisp)" ] && ok "multi batch: per-message state removed at the final batch" || bad "state left behind" "$(ls "$mdir")"

# --- multi batch that ends up within the cap: nothing changes ---
L c10 10 50; L c8 8 50; L c9 9 50; L c18 18 50; L c1 1 40; L c5 5 50; L c12 12 50
res="$(shown "m4-$run" "$c10" "$c8" "")"
[ "$res" = "${c18%$'\n'}" ] && ok "multi batch within the cap: shown verbatim (900 chars)" || bad "within cap verbatim" "$(clen "$res")"
# a reply between budget and the cap is held then released whole
res="$(shown "m5-$run" "$c10" "$c9" "$c1" "")"
[ "$res" = "${c10}${c9}${c1%$'\n'}" ] && ok "reply just under the cap (990) shown whole, not condensed" || bad "just under cap" "$(clen "$res")"

# --- approvals: no output, oneshot marker kept ---
sid="ap-$run"; mkdir -p "$mdir"
printf oneshot >"$(marker "$sid")"
call "$(batch "m6-$run" 0 true "$long" "$sid")"
[ "$rc" -eq 0 ] && [ -z "$out" ] && ok "oneshot approval: no output" || bad "oneshot output" "$out"
[ "$(cat "$(marker "$sid")" 2>/dev/null)" = oneshot ] && ok "oneshot approval not cleared" || bad "oneshot cleared"
printf session >"$(marker "$sid")"
call "$(batch "m7-$run" 0 true "$long" "$sid")"
[ "$rc" -eq 0 ] && [ -z "$out" ] && ok "session approval: no output" || bad "session output" "$out"
[ "$(cat "$(marker "$sid")" 2>/dev/null)" = session ] && ok "session approval kept" || bad "session cleared"

# --- code fence never left open ---
fenced="$c5"$'```\n'"$c12$c12"
call "$(batch "m8-$run" 0 true "$fenced")"
dc="$(jq -j '.hookSpecificOutput.displayContent' <<<"$out" 2>/dev/null)"
fences="$(grep -c '^```' <<<"$dc")"
[ -n "$dc" ] && [ $((fences % 2)) -eq 0 ] && [ "$(clen "$dc")" -le "$cap" ] && ok "fence cut mid-block is closed ($fences fence lines)" || bad "fence left open" "$dc"
res="$(shown "m9-$run" "$c5"$'```\n' "$c8" "$c8" "")"
fences="$(grep -c '^```' <<<"$res")"
[ $((fences % 2)) -eq 0 ] && [ "$(clen "$res")" -le "$cap" ] && grep -q 'full reply was' <<<"$res" && ok "fence cut across batches is closed" || bad "fence across batches" "$res"

# --- one enormous line: still within the cap, with the note ---
call "$(batch "m10-$run" 0 true "$(filler 5000)")"
dc="$(jq -j '.hookSpecificOutput.displayContent' <<<"$out" 2>/dev/null)"
[ -n "$dc" ] && [ "$(clen "$dc")" -le "$cap" ] && grep -q 'full reply was 5000 characters' <<<"$dc" && ok "single huge line condensed within the cap" || bad "huge line" "$(clen "$dc")"

# --- multi-byte counted as code points ---
call "$(batch "m11-$run" 0 true "$(printf '😀%.0s' $(seq 1 1000))")"
[ -z "$out" ] && ok "1000 emoji: no output" || bad "1000 emoji" "$out"
call "$(batch "m12-$run" 0 true "$(printf '😀%.0s' $(seq 1 1001))")"
grep -q 'full reply was 1001 characters' <<<"$out" && ok "1001 emoji: condensed, counted in code points" || bad "1001 emoji" "$out"

# --- headless entrypoints exempt ---
for ep in sdk-cli sdk-ts; do
  out="$(printf '%s' "$(batch "mh-$ep-$run" 0 true "$long")" | CLAUDE_CODE_ENTRYPOINT=$ep bash "$hook" 2>/dev/null)"; rc=$?
  [ "$rc" -eq 0 ] && [ -z "$out" ] && ok "headless $ep: no output" || bad "headless $ep" "$out"
done
out="$(printf '%s' "$(batch "mh-cli-$run" 0 true "$long")" | CLAUDE_CODE_ENTRYPOINT=cli bash "$hook" 2>/dev/null)"
[ -n "$out" ] && ok "entrypoint cli keeps the cap" || bad "cli exempt" ""

# --- fail open ---
for bad_in in "" "not json" "[1,2]" '{"hook_event_name":"MessageDisplay"}' '{"hook_event_name":"MessageDisplay","message_id":"x","index":0,"final":true,"delta":5}'; do
  call "$bad_in"
  [ "$rc" -eq 0 ] && [ -z "$out" ] && ok "malformed input exits 0 silently: ${bad_in:0:40}" || bad "malformed: $bad_in" "rc=$rc out=$out"
done
# jq missing
nojq="$(mktemp -d)"; for t in bash cat tr sed grep head tail date mkdir rm find dirname readlink stat sort mktemp; do p="$(command -v $t)" && ln -s "$p" "$nojq/$t"; done
out="$(printf '%s' "$(batch "mj-$run" 0 true "$long")" | PATH="$nojq" /bin/bash "$hook" 2>/dev/null)"; rc=$?
[ "$rc" -eq 0 ] && [ -z "$out" ] && ok "jq missing: exit 0, no output" || bad "jq missing" "rc=$rc out=$out"
rm -rf "$nojq"

# --- large reply (~200 KB) across batches is condensed, never silently dropped ---
L c100 100 100; b=(); for i in $(seq 1 20); do b+=("$c100"); done; b+=("")
res="$(shown "big-$run" "${b[@]}")"
[ "$(clen "$res")" -le "$cap" ] && grep -q 'full reply was 200000 characters' <<<"$res" && ok "200 KB reply: condensed within the cap with the real total" || bad "200 KB reply" "$(clen "$res") ${res: -120}"
[ -z "$(ls "$mdir" 2>/dev/null | grep msgdisp)" ] && ok "200 KB reply: state and held files removed at the end" || bad "big state left" "$(ls "$mdir")"

# --- held state is private (mode 600) ---
L h9 9 100
call "$(batch "mode-$run" 0 false "$h9")"; call "$(batch "mode-$run" 1 false "$h9")"
modes="$(stat -c %a "$mdir"/msgdisp-mode-* 2>/dev/null | sort -u | tr '\n' ' ')"
[ -n "$modes" ] && [ "$modes" = "600 " ] && ok "per-message state and held files are mode 600" || bad "state modes" "$modes"
call "$(batch "mode-$run" 2 true "")"

# --- failure while holding releases the held text (fail open) ---
corrupt() { printf 'garbage{' >"$mdir/msgdisp-$1"; }
# 3 batches: 9 lines, 9 lines (second one starts holding), then the final one
dcont() { local r; r="$(jq -j '.hookSpecificOutput.displayContent' <<<"$out" 2>/dev/null; echo .)"; DC="${r%.}"; }
call "$(batch "fo1-$run" 0 false "$h9")"; dcont; s0="$DC"
call "$(batch "fo1-$run" 1 false "$h9")"; d1="$out"; dcont; s1="$DC"
jq -e '.hookSpecificOutput.displayContent == ""' <<<"$d1" >/dev/null 2>&1 && ok "fail-open setup: second batch is being held" || bad "fo1 setup" "$d1"
corrupt "fo1-$run"
call "$(batch "fo1-$run" 2 true "$h9")"
dcont; dc="$s0$s1$DC"
[ "$dc" = "$h9$h9$h9" ] && ok "final batch with unreadable state: whole reply reaches the screen" || bad "fail-open final" "$(clen "$dc")"
# same on a middle batch, then the rest of the message passes through
call "$(batch "fo2-$run" 0 false "$h9")"; dcont; s0="$DC"; call "$(batch "fo2-$run" 1 false "$h9")"; dcont; s1="$DC"
corrupt "fo2-$run"
call "$(batch "fo2-$run" 2 false "$h9")"
dcont; dc="$s0$s1$DC"
[ "$dc" = "$h9$h9$h9" ] && ok "mid-message failure: held text plus delta released, nothing missing" || bad "fail-open middle" "$(clen "$dc")"
call "$(batch "fo2-$run" 3 false "$h9")"
[ -z "$out" ] && ok "after a release the rest of the message shows as is" || bad "post-release" "$out"
call "$(batch "fo2-$run" 4 true "")"
[ -z "$out" ] && [ -z "$(ls "$mdir" | grep 'msgdisp-fo2')" ] && ok "release state cleaned at the final batch" || bad "fo2 final" "$out $(ls "$mdir")"

# --- ~~~ and longer backtick fences are closed with their own marker ---
tfence="$c5"$'~~~\n'"$c12$c12"
res="$(shown "tf-$run" "$tfence" "")"
[ "$(grep -c '^~~~' <<<"$res")" -eq 2 ] && [ "$(clen "$res")" -le "$cap" ] && ok "~~~ fence cut mid-block is closed with ~~~" || bad "tilde fence" "$res"
qfence="$c5"$'````\n'"$c1"$'```\n'"$c12$c12"
res="$(shown "qf-$run" "$qfence" "")"
grep -q '^````$' <<<"$(tail -n 3 <<<"$res")" && [ "$(clen "$res")" -le "$cap" ] && ok "4-backtick fence (with an inner triple-backtick line) closed with 4 backticks" || bad "4-backtick fence" "$res"

# --- the exemption is decided once per message and cached ---
tdir="$(mktemp -d)"; printf '%s\n' '{"entrypoint":"sdk-cli","type":"user"}' >"$tdir/t.jsonl"
tb() { jq -n --arg t "$tdir/t.jsonl" --argjson i "$1" --arg f "$2" --arg d "$3" '{hook_event_name:"MessageDisplay",session_id:"ep-s",turn_id:"t",message_id:"epm",index:$i,final:($f=="true"),delta:$d,transcript_path:$t}'; }
call "$(tb 0 false "$c10")"; [ -z "$out" ] && ok "transcript says sdk-cli: exempt on the first batch" || bad "ep first" "$out"
rm -f "$tdir/t.jsonl"
call "$(tb 1 false "$c18")"; [ -z "$out" ] && ok "exempt decision cached: later batch needs no transcript" || bad "ep cached" "$out"
call "$(tb 2 true "")"; rm -rf "$tdir"

# --- Stop hook coordination marker ---
ckey() { printf '%s' "$1" | tr -c 'A-Za-z0-9_-' '_'; }
cmark="$mdir/reply-cap-condensed-$(ckey "cm-$run")"
SID="cm-$run" shown "cm1-$run" "$c10" "$c18" "" >/dev/null
[ -f "$cmark" ] && [ "$(stat -c %a "$cmark")" = 600 ] && ok "condensed final batch records a mode-600 session marker" || bad "condensed marker" "$(ls -l "$mdir" | grep condensed)"
stopout="$(jq -n --arg m "$(filler 2000)" '{hook_event_name:"Stop",session_id:"cm-'"$run"'",last_assistant_message:$m}' | bash "$hooks/enforce-response-cap.sh" 2>&1)"
[ -z "$stopout" ] && [ ! -e "$cmark" ] && ok "Stop hook stays silent for a condensed reply and clears the marker" || bad "stop after condense" "$stopout"
rm -f "$cmark"
SID="cm2-$run" shown "cm2-$run" "$c10" "" >/dev/null
[ ! -e "$mdir/reply-cap-condensed-$(ckey "cm2-$run")" ] && ok "a reply within the cap leaves no marker" || bad "marker for short"

echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
