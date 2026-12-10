#!/usr/bin/env bash
# Payload-driven tests for context-docs-start.sh, require-acceptance-criteria.sh
# and handback-gate.sh. Temporary HOME and git repos; state files go under the
# scratchpad dir (override with SCRATCH). Never touches live ~/.claude files.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
hooks="$(cd "$here/.." && pwd)"
export HOME; HOME="$(mktemp -d)"
trap 'rm -rf "$HOME"' EXIT
scratch="${SCRATCH:-/home/messyginger0804/.cache/tmp/claude-1000/-home-messyginger0804/7d9c7718-6dce-42d0-bf45-720a9e7269da/scratchpad}"
mkdir -p "$scratch"; export TMPDIR="$scratch"
unset CLAUDE_ACCEPTANCE_GATE
run="$(date +%s)-$$"   # unique agent ids per run, state files persist in scratch

start="$hooks/context-docs-start.sh"; req="$hooks/require-acceptance-criteria.sh"; hb="$hooks/handback-gate.sh"
pass=0; fail=0
ok() { pass=$((pass + 1)); echo "ok   - $1"; }
bad() { fail=$((fail + 1)); echo "FAIL - $1 ${2:-}"; }

# Repos
opted="$HOME/opted"; plain="$HOME/plain"; nonrepo="$HOME/nonrepo"; big="$HOME/big"
for r in "$opted" "$plain" "$big"; do mkdir -p "$r"; git -C "$r" init -q; done
mkdir -p "$nonrepo" "$opted/docs/context" "$opted/sub" "$big/docs/context"
printf -- '- [auth.md](auth.md) : read when changing auth\n' >"$opted/docs/context/INDEX.md"
head -c 5000 /dev/zero | tr '\0' 'x' >"$big/docs/context/INDEX.md"

# call SCRIPT PAYLOAD -> sets out, rc
call() { out="$(printf '%s' "$2" | bash "$1" 2>&1)"; rc=$?; }
# expect NAME SCRIPT PAYLOAD KIND  (KIND: none | ctx | deny | block)
expect() {
  local name="$1" script="$2" payload="$3" kind="$4" got=none
  call "$script" "$payload"
  if [ -n "$out" ]; then
    if jq -e '.hookSpecificOutput.permissionDecision=="deny" and .hookSpecificOutput.hookEventName=="PreToolUse" and (.hookSpecificOutput.permissionDecisionReason|length>0)' <<<"$out" >/dev/null 2>&1; then got=deny
    elif jq -e '.decision=="block" and (.reason|length>0)' <<<"$out" >/dev/null 2>&1; then got=block
    elif jq -e '.hookSpecificOutput.hookEventName and (.hookSpecificOutput.additionalContext|length>0)' <<<"$out" >/dev/null 2>&1; then got=ctx
    else got=garbage; fi
  fi
  if [ "$rc" -eq 0 ] && [ "$got" = "$kind" ]; then ok "$name"; else bad "$name" "(expected $kind, got $got, rc=$rc) $out"; fi
}
ctx_of() { jq -r '.hookSpecificOutput.additionalContext' <<<"$out"; }
ss() { jq -n --arg c "$1" '{hook_event_name:"SessionStart",source:"startup",cwd:$c}'; }
sa() { jq -n --arg c "$1" --arg t "$2" '{hook_event_name:"SubagentStart",cwd:$c,agent_id:"x",agent_type:$t}'; }

# --- context-docs-start.sh ---
expect "SessionStart opted-in injects" "$start" "$(ss "$opted")" ctx
grep -q 'read when changing auth' <<<"$(ctx_of)" && grep -q 'errors.md' <<<"$(ctx_of)" && ok "SessionStart content has INDEX and lead-in" || bad "SessionStart content"
[ "$(jq -r '.hookSpecificOutput.hookEventName' <<<"$out")" = SessionStart ] && ok "SessionStart event name echoed" || bad "event name"
expect "SessionStart from subdirectory of opted repo injects" "$start" "$(ss "$opted/sub")" ctx
expect "SessionStart plain repo silent" "$start" "$(ss "$plain")" none
expect "SessionStart non-repo silent" "$start" "$(ss "$nonrepo")" none
expect "SessionStart missing cwd silent" "$start" '{"hook_event_name":"SessionStart"}' none
expect "SessionStart oversize INDEX truncated" "$start" "$(ss "$big")" ctx
c="$(ctx_of)"; grep -q 'truncated' <<<"$c" && [ "$(grep -oE 'x+' <<<"$c" | awk '{ if (length($0) > m) m = length($0) } END { print m }')" -eq 3000 ] && ok "truncation at 3000 chars and says so" || bad "truncation"
expect "SubagentStart executor opted-in" "$start" "$(sa "$opted" executor)" ctx
c="$(ctx_of)"; grep -q 'read when changing auth' <<<"$c" && grep -q 'Context docs: updated' <<<"$c" && grep -q 'Acceptance check' <<<"$c" && ok "executor gets INDEX plus both standing instructions" || bad "executor content"
expect "SubagentStart executor plain repo still gets instructions" "$start" "$(sa "$plain" executor)" ctx
c="$(ctx_of)"; grep -q 'Context docs: updated' <<<"$c" && grep -q 'Acceptance check' <<<"$c" && ! grep -q 'read when changing auth' <<<"$c" && ok "executor plain: instructions only" || bad "executor plain content"
expect "SubagentStart executor non-repo gets instructions" "$start" "$(sa "$nonrepo" executor)" ctx
expect "SubagentStart Explore opted-in gets INDEX" "$start" "$(sa "$opted" Explore)" ctx
c="$(ctx_of)"; grep -q 'read when changing auth' <<<"$c" && ! grep -q 'Acceptance check' <<<"$c" && ! grep -q 'Context docs: updated' <<<"$c" && ok "Explore gets only INDEX content" || bad "Explore content"
expect "SubagentStart Explore plain repo gets only the length line" "$start" "$(sa "$plain" Explore)" ctx
c="$(ctx_of)"; grep -q 'characters' <<<"$c" && ! grep -q 'Acceptance check' <<<"$c" && ! grep -q 'Context docs' <<<"$c" && ok "Explore plain: length line only" || bad "Explore plain content" "$c"
expect "SubagentStart Explore non-repo gets only the length line" "$start" "$(sa "$nonrepo" Explore)" ctx
c="$(ctx_of)"; grep -q 'Tried and failed' <<<"$(call "$start" "$(sa "$opted" executor)"; ctx_of)" && grep -q 'bare met' <<<"$(call "$start" "$(sa "$plain" executor)"; ctx_of)" && ok "start text mentions Tried and failed and evidence rule" || bad "start text"
# error-ledger fields: Signature, Status, Guard (start text, skill template, repo header)
c="$(call "$start" "$(sa "$opted" executor)"; ctx_of)"
grep -q 'Signature' <<<"$c" && grep -q 'Status' <<<"$c" && ok "start text names Signature and Status" || bad "start text Signature/Status"
c="$(call "$start" "$(sa "$opted" Explore)"; ctx_of)"
grep -q 'Signature' <<<"$c" && ok "session-style start text (Explore) names Signature" || bad "Explore start text Signature"
skill="$here/../../skills/context-docs/SKILL.md"
repo_errors="$here/../../../../docs/context/errors.md"
tpl="$(awk '/^## Error log entry/{f=1} f' "$skill")"
grep -q '^- Signature:' <<<"$tpl" && grep -q '^- Status:' <<<"$tpl" && grep -q '^- Guard:' <<<"$tpl" && ok "skill template has Signature, Status, Guard lines" || bad "skill template fields"
grep -qi 'optional' <<<"$(grep -i 'Signature' <<<"$tpl")" && ok "skill marks the new fields optional" || bad "skill optional wording"
grep -qi 'search' <<<"$tpl" && grep -qi 'not fixed' <<<"$tpl" && ok "skill states the search-first usage rule" || bad "skill usage rule"
grep -q 'Signature' <<<"$(sed -n '/^## Scaffold/,/^## Add or update/p' "$skill")" && ok "skill scaffold step lists the new fields" || bad "skill scaffold step"
grep -q 'Signature' <<<"$(sed -n 3p "$repo_errors")" && grep -q 'Guard' <<<"$(sed -n 3p "$repo_errors")" && ok "repo errors.md header lists the new fields" || bad "repo errors.md header"
CLAUDE_ACCEPTANCE_GATE=off call "$start" "$(sa "$plain" executor)"
c="$(ctx_of)"; grep -q 'Context docs: updated' <<<"$c" && ! grep -q 'Acceptance check' <<<"$c" && ok "gate off drops acceptance instruction" || bad "gate off start"

# --- require-acceptance-criteria.sh ---
ag() { jq -n --arg p "$1" --arg t "$2" --arg id "${3:-}" '{hook_event_name:"PreToolUse",tool_name:"Agent",tool_input:({prompt:$p,description:"d",model:"haiku"} + (if $t=="" then {} else {subagent_type:$t} end))} + (if $id=="" then {} else {agent_id:$id} end)'; }
expect "Agent without criteria denied" "$req" "$(ag $'Do the thing\nnow' executor)" deny
expect "Agent with '## Done when' allowed" "$req" "$(ag $'Do it\n\n## Done when\n- x' executor)" none
expect "Agent with 'Acceptance criteria:' allowed" "$req" "$(ag $'Do it\nAcceptance criteria:\n- x' executor)" none
expect "Agent with bold '**Definition of done**' allowed" "$req" "$(ag $'Do it\n**Definition of done**\n- x' executor)" none
expect "Agent with 'Done means' allowed" "$req" "$(ag $'Do it\ndone means x' executor)" none
expect "Agent criteria phrase mid-sentence still denied" "$req" "$(ag 'tell me when done when finished' executor)" deny
expect "Exempt type without criteria allowed" "$req" "$(ag 'find it' Explore)" none
expect "Empty subagent_type counts as non-exempt" "$req" "$(ag 'do it' '')" deny
expect "Agent call inside a subagent allowed" "$req" "$(ag 'do it' executor sub1)" none
CLAUDE_ACCEPTANCE_GATE=off call "$req" "$(ag 'do it' executor)"; [ -z "$out" ] && [ "$rc" -eq 0 ] && ok "gate off allows Agent without criteria" || bad "gate off req"

# --- handback-gate.sh ---
good=$'Did the work.\n\nAcceptance check\n- tests pass : met : ran suite\n- docs updated : met : edited\n\nContext docs: no change needed, tiny fix'
pre() { jq -n --arg m "$1" --arg id "$2" --arg t "${3:-executor}" --arg s "$scratch" '{hook_event_name:"PreToolUse",tool_name:"SubagentHandback",agent_id:$id,agent_type:$t,scratchpad_dir:$s,tool_input:{message:$m}}'; }
stp() { jq -n --arg m "$1" --arg id "$2" --arg a "${3:-false}" --arg t "${4:-executor}" --arg s "$scratch" '{hook_event_name:"SubagentStop",agent_id:$id,agent_type:$t,scratchpad_dir:$s,stop_hook_active:($a=="true"),last_assistant_message:$m}'; }
expect "handback with full section and Context docs allowed" "$hb" "$(pre "$good" "p1-$run")" none
expect "handback with markdown heading section allowed" "$hb" "$(pre $'x\n## Acceptance check\n- a : met : e\n\nContext docs: none in this repo' "p1b-$run")" none
expect "handback without Acceptance check sent back" "$hb" "$(pre $'Done.\nContext docs: none in this repo' "p2-$run")" deny
grep -q 'Acceptance check' <<<"$(jq -r .hookSpecificOutput.permissionDecisionReason <<<"$out")" && ok "reason names the missing section" || bad "reason text"
expect "handback with 'not met' sent back" "$hb" "$(pre $'x\nAcceptance check\n- a : met : e\n- b : not met : failed\n\nContext docs: none in this repo' "p3-$run")" deny
grep -q 'blocks' <<<"$(jq -r .hookSpecificOutput.permissionDecisionReason <<<"$out")" && ok "not met reason asks what blocks" || bad "not met reason"
expect "handback with literal 'met | not met' template line not flagged" "$hb" "$(pre $'x\nAcceptance check\n- a : met | not met : e\n\nContext docs: none in this repo' "p3b-$run")" none
expect "handback missing Context docs line sent back" "$hb" "$(pre $'x\nAcceptance check\n- a : met : e' "p4-$run")" deny
expect "handback missing both sent back (combined)" "$hb" "$(pre 'nothing' "p5-$run")" deny
r="$(jq -r .hookSpecificOutput.permissionDecisionReason <<<"$out")"; grep -q 'Acceptance check' <<<"$r" && grep -q 'Context docs' <<<"$r" && ok "combined reason lists both problems" || bad "combined reason"
id="cap-$run"; badmsg='no report format'
expect "attempt 1 sent back" "$hb" "$(pre "$badmsg" "$id")" deny
expect "attempt 2 sent back" "$hb" "$(pre "$badmsg" "$id")" deny
expect "attempt 3 allowed by the cap" "$hb" "$(pre "$badmsg" "$id")" none
expect "handback exempt agent type allowed" "$hb" "$(pre "$badmsg" "ex-$run" Explore)" none
expect "handback from main session (no agent_id) allowed" "$hb" "$(pre "$badmsg" "")" none
CLAUDE_ACCEPTANCE_GATE=off call "$hb" "$(pre "$badmsg" "off-$run")"; [ -z "$out" ] && [ "$rc" -eq 0 ] && ok "gate off allows handback" || bad "gate off hb"
expect "SubagentStop bad message blocked" "$hb" "$(stp "$badmsg" "s1-$run")" block
expect "SubagentStop good message allowed" "$hb" "$(stp "$good" "s2-$run")" none
expect "SubagentStop with stop_hook_active allowed" "$hb" "$(stp "$badmsg" "s3-$run" true)" none
expect "SubagentStop exempt type allowed" "$hb" "$(stp "$badmsg" "s4-$run" false Plan)" none
expect "SubagentStop capped after two blocks" "$hb" "$(stp "$badmsg" "s5-$run")" block
expect "SubagentStop second block" "$hb" "$(stp "$badmsg" "s5-$run")" block
expect "SubagentStop third allowed by cap" "$hb" "$(stp "$badmsg" "s5-$run")" none
expect "handback passes" "$hb" "$(pre "$good" "s6-$run")" none
expect "SubagentStop after passed handback allowed without re-check" "$hb" "$(stp "$badmsg" "s6-$run")" none
# state fallback to XDG cache when scratchpad_dir absent
export XDG_CACHE_HOME="$HOME/cache"
call "$hb" "$(pre "$badmsg" "fb-$run" | jq 'del(.scratchpad_dir)')"
ls "$XDG_CACHE_HOME"/claude-hooks/handback-fb-* >/dev/null 2>&1 && ok "state falls back to XDG cache dir" || bad "xdg fallback"
unset XDG_CACHE_HOME

# --- review fixes: Context docs variants (item 1) ---
n=0
okhdr=$'Acceptance check\n- a : met : e\n\n'
for cd in '- Context docs: none' '> Context docs: updated x' '**Context docs**: none' '**Context docs:** updated x' 'Context docs : none' 'context docs - none' '* Context docs: none' '1. Context docs: none' 'Context docs – none' 'Context docs — none' '__Context docs__: none'; do
  n=$((n + 1)); expect "Context docs variant allowed: $cd" "$hb" "$(pre "$okhdr$cd" "cdv$n-$run")" none
done
expect "Context docs mid-sentence still sent back" "$hb" "$(pre "${okhdr}I updated the Context docs: none needed" "cdm-$run")" deny

# --- header variants (item 4) ---
n=0
for h in '## Acceptance check' '**Acceptance check**' 'Acceptance check:' '- Acceptance check' '1. Acceptance check' '### Acceptance check (4/4)' 'Acceptance checks' '# ACCEPTANCE CHECK'; do
  n=$((n + 1)); expect "header variant allowed: $h" "$hb" "$(pre "$h"$'\n- a : met : e\n\nContext docs: none' "hv$n-$run")" none
done
expect "header variant with unmet line sent back" "$hb" "$(pre $'### Acceptance check (1/2)\n- a : not met : e\nContext docs: none' "hvu-$run")" deny

# --- status parsing (item 2) ---
n=0
st() { n=$((n + 1)); expect "$1" "$hb" "$(pre $'Acceptance check\n'"$2"$'\n\nContext docs: none' "st$n-$run")" "$3"; }
st "met line with 'not met' in evidence is met" '- X : met : the old method was not met by tests' none
st "met with 'method' and 'metric' words" '- parameters and symmetric metric : met : method ok' none
st "unmet sent back" '- X : unmet : broken' deny
st "partially met sent back" '- X : partially met : half' deny
st "not met with dash separator sent back" '- X - not met - failed' deny
st "bold not met sent back" '- X : **not met** : failed' deny
st "status followed by paren (not met)" '- X : not met (flaky)' deny
st "status followed by paren (met)" '- X : met (all green)' none
st "table row met allowed" '| X | met | ok |' none
st "table row not met sent back" '| X | not met | fail |' deny
st "em dash separators met" '- X — met — fine' none
st "fallback whole-word: not met sent back" '- X was not met' deny
st "fallback whole-word: met allowed" '- X was met : ran it' none
st "check mark line met" '✓ X : met : ok' none
st "cross mark line unmet" '✗ X : unmet : no' deny
st "template line met | not met ignored" '- X : met | not met : e' none
st "numbered criterion not met sent back" '1. X : not met : e' deny
st "no criterion lines: plain not met line evaluated" 'X : not met : e' deny

# --- section boundaries (item 3) ---
expect "prose with 'not met' after bold label ignored" "$hb" "$(pre $'Acceptance check\n- a : met : e\n\n**Files changed**\nThe requirement was not met earlier but is now.\n\nContext docs: none' "sb1-$run")" none
expect "prose after Open questions label ignored" "$hb" "$(pre $'**Acceptance check**\n- a : met : e\n**Open questions:**\nStill not met in staging\nContext docs: none' "sb2-$run")" none
expect "prose after heading ignored" "$hb" "$(pre $'Acceptance check\n- a : met : e\n## Notes\n- b : not met : x\nContext docs: none' "sb3-$run")" none
expect "non-criterion prose inside section ignored when bullets exist" "$hb" "$(pre $'Acceptance check\nIt was not met at first.\n- a : met : e\nContext docs: none' "sb4-$run")" none
expect "section ends at Context docs line" "$hb" "$(pre $'Acceptance check\n- a : met : e\nContext docs: none, requirement not met elsewhere' "sb5-$run")" none

# --- missing/null/non-string text (item 6) ---
sid="nostr-$run"
for body in '{}' '{"message":null}' '{"message":5}' '{"message":["x"]}'; do
  call "$hb" "$(jq -n --argjson ti "$body" --arg id "$sid" --arg s "$scratch" '{hook_event_name:"PreToolUse",agent_id:$id,agent_type:"executor",scratchpad_dir:$s,tool_input:$ti}')"
  [ "$rc" -eq 0 ] && [ -z "$out" ] && ok "PreToolUse message $body allowed" || bad "message $body" "$out"
done
call "$hb" "$(jq -n --arg id "$sid" --arg s "$scratch" '{hook_event_name:"SubagentStop",agent_id:$id,agent_type:"executor",scratchpad_dir:$s,last_assistant_message:null}')"
[ "$rc" -eq 0 ] && [ -z "$out" ] && ok "SubagentStop null last_assistant_message allowed" || bad "null last msg"
call "$hb" "$(jq -n --arg id "$sid" --arg s "$scratch" '{hook_event_name:"SubagentStop",agent_id:$id,agent_type:"executor",scratchpad_dir:$s}')"
[ "$rc" -eq 0 ] && [ -z "$out" ] && ok "SubagentStop missing last_assistant_message allowed" || bad "missing last msg"
[ ! -e "$scratch/handback-$sid.state" ] && ok "non-string messages not counted as send-backs" || bad "state written for non-string"

# --- robustness (item 7) ---
out="$(pre "$badmsg" "nohome-$run" | jq 'del(.scratchpad_dir)' | env -u HOME -u XDG_CACHE_HOME bash "$hb" 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && [ -z "$out" ] && ok "HOME unset and no scratchpad_dir: allowed silently" || bad "HOME unset" "rc=$rc $out"
ro="$HOME/ro"; mkdir -p "$ro"; chmod 500 "$ro"
out="$(pre "$badmsg" "ro-$run" | jq --arg d "$ro/sub" '.scratchpad_dir=$d' | XDG_CACHE_HOME="$ro/cache" bash "$hb" 2>&1 >/dev/null)"
[ -z "$out" ] && ok "unwritable state dir prints nothing to stderr" || bad "unwritable stderr" "$out"
chmod 700 "$ro"
longid="$(head -c 400 /dev/zero | tr '\0' 'a')$run"
out="$(pre "$badmsg" "$longid" | bash "$hb" 2>&1 >/dev/null)"; [ -z "$out" ] && ok "over-long agent_id no stderr" || bad "long id" "$out"
ls "$scratch" | awk '/^handback-a+/ && length($0) > 130 {f=1} END{exit f}' && ok "sanitised id length capped" || bad "id length"

# --- state lifecycle (item 8) ---
id="life-$run"
expect "lifecycle: good handback passes" "$hb" "$(pre "$good" "$id")" none
expect "lifecycle: SubagentStop after pass allowed" "$hb" "$(stp "$badmsg" "$id")" none
[ ! -e "$scratch/handback-$id.state" ] && ok "lifecycle: SubagentStop cleared state" || bad "state not cleared"
expect "lifecycle: resumed agent bad handback sent back again" "$hb" "$(pre "$badmsg" "$id")" deny
expect "lifecycle: resumed agent second bad sent back" "$hb" "$(pre "$badmsg" "$id")" deny
expect "lifecycle: resumed agent third allowed by cap" "$hb" "$(pre "$badmsg" "$id")" none
expect "lifecycle: SubagentStop after cap does not re-block" "$hb" "$(stp "$badmsg" "$id")" none
id="life2-$run"
expect "lifecycle: pass then fresh count on next handback (1)" "$hb" "$(pre "$good" "$id")" none
expect "lifecycle: bad handback after pass starts fresh (deny)" "$hb" "$(pre "$badmsg" "$id")" deny
[ "$(cat "$scratch/handback-$id.state")" = 1 ] && ok "lifecycle: fresh count is 1" || bad "fresh count"

# --- criteria prefixes and success criteria (item 5) ---
expect "'- Done when tests pass' allowed" "$req" "$(ag $'Do it\n- Done when tests pass' executor)" none
expect "'2. Acceptance criteria' allowed" "$req" "$(ag $'Do it\n2. Acceptance criteria' executor)" none
expect "'Success criteria:' allowed" "$req" "$(ag $'Do it\nSuccess criteria:\n- x' executor)" none
expect "'## Success criteria' allowed" "$req" "$(ag $'Do it\n## Success criteria' executor)" none
expect "'success criteria' mid-sentence denied" "$req" "$(ag 'please define success criteria later' executor)" deny

# --- report size cap ---
unset CLAUDE_HANDBACK_MAX_CHARS
filler() { head -c "$1" /dev/zero | tr '\0' 'y'; }
longgood="$good"$'\n'"$(filler 4100)"
expect "over-limit report from gated type sent back" "$hb" "$(pre "$longgood" "sz1-$run")" deny
r="$(jq -r .hookSpecificOutput.permissionDecisionReason <<<"$out")"
grep -q 'limit is 4000' <<<"$r" && grep -q 'path' <<<"$r" && grep -q 'file' <<<"$r" && ok "size reason names the limit and a file path" || bad "size reason" "$r"
expect "over-limit report from exempt type sent back" "$hb" "$(pre "$(filler 4100)" "sz2-$run" Explore)" deny
expect "under-limit report from exempt type allowed" "$hb" "$(pre "$(filler 3900)" "sz3-$run" Explore)" none
expect "under-limit good report unaffected" "$hb" "$(pre "$good$(filler 3000)" "sz4-$run")" none
expect "code blocks count toward the limit" "$hb" "$(pre "$good"$'\n```\n'"$(filler 4100)"$'\n```' "sz5-$run")" deny
expect "SubagentStop over-limit exempt blocked" "$hb" "$(stp "$(filler 4100)" "sz6-$run" false Plan)" block
expect "exactly at the limit allowed" "$hb" "$(pre "$(filler 4000)" "sz7-$run" Explore)" none
expect "one over the limit sent back" "$hb" "$(pre "$(filler 4001)" "sz8-$run" Explore)" deny
CLAUDE_HANDBACK_MAX_CHARS=100 call "$hb" "$(pre "$(filler 150)" "sz9-$run" Explore)"
jq -e '.hookSpecificOutput.permissionDecision=="deny"' <<<"$out" >/dev/null 2>&1 && grep -q 'limit is 100' <<<"$out" && ok "env override lowers the limit" || bad "env override low" "$out"
CLAUDE_HANDBACK_MAX_CHARS=9000 call "$hb" "$(pre "$(filler 5000)" "sz10-$run" Explore)"
[ -z "$out" ] && [ "$rc" -eq 0 ] && ok "env override raises the limit" || bad "env override high" "$out"
for badv in abc 0 -5 1.5 ''; do
  CLAUDE_HANDBACK_MAX_CHARS="$badv" call "$hb" "$(pre "$(filler 4100)" "szb-${badv:-empty}-$run" Explore)"
  jq -e '.hookSpecificOutput.permissionDecision=="deny"' <<<"$out" >/dev/null 2>&1 && grep -q 'limit is 4000' <<<"$out" && ok "bad CLAUDE_HANDBACK_MAX_CHARS '$badv' uses default" || bad "bad env '$badv'" "$out"
done
grep -q '4235 characters' <<<"$(CLAUDE_HANDBACK_MAX_CHARS= call "$hb" "$(pre "$longgood" "szlen-$run")"; echo "$out")" && ok "reason contains the actual length" || bad "reason length"
call "$hb" "$(pre "$(filler 4100)" "szlen2-$run" Explore)"; grep -q 'is 4100 characters' <<<"$out" && grep -q 'exactly 4000 is fine' <<<"$out" && grep -q 'If you can write files' <<<"$out" && ok "reason has length, boundary and optional file hint" || bad "reason wording" "$out"
emoji="$(jq -rn '[range(4000)|"😀"]|join("")')"
LC_ALL=C call "$hb" "$(pre "$emoji" "szemo-$run" Explore)"; [ -z "$out" ] && [ "$rc" -eq 0 ] && ok "4000 emoji pass under LC_ALL=C (chars, not bytes)" || bad "emoji bytes counted" "$out"
LC_ALL=C call "$hb" "$(pre "${emoji}😀" "szemo2-$run" Explore)"; grep -q 'is 4001 characters' <<<"$out" && ok "4001 emoji sent back with char count" || bad "emoji over" "$out"
CLAUDE_HANDBACK_MAX_CHARS=08 call "$hb" "$(pre "$(filler 9)" "sz08-$run" Explore)"; grep -q 'limit is 8 ' <<<"$out" && ok "override 08 is decimal 8" || bad "override 08" "$out"
CLAUDE_HANDBACK_MAX_CHARS=09 call "$hb" "$(pre "$(filler 9)" "sz09-$run" Explore)"; [ -z "$out" ] && ok "override 09 is decimal 9 (9 chars pass)" || bad "override 09" "$out"
CLAUDE_HANDBACK_MAX_CHARS=09 call "$hb" "$(pre "$(filler 10)" "sz09b-$run" Explore)"; grep -q 'limit is 9 ' <<<"$out" && ok "override 09 limits at 9" || bad "override 09b" "$out"
expect "combined: long and no Acceptance check" "$hb" "$(pre "$(filler 4100)"$'\nContext docs: none' "sz11-$run")" deny
r="$(jq -r .hookSpecificOutput.permissionDecisionReason <<<"$out")"
grep -q 'limit is 4000' <<<"$r" && grep -q 'Acceptance check' <<<"$r" && ok "combined reason has size and acceptance problems" || bad "combined size reason" "$r"
id="szcap-$run"; lm="$(filler 4100)"
expect "size attempt 1 sent back" "$hb" "$(pre "$lm" "$id" Explore)" deny
expect "size attempt 2 sent back" "$hb" "$(pre "$lm" "$id" Explore)" deny
expect "size attempt 3 passes by the cap" "$hb" "$(pre "$lm" "$id" Explore)" none
CLAUDE_ACCEPTANCE_GATE=off call "$hb" "$(pre "$lm" "szoff-$run" Explore)"; [ -z "$out" ] && [ "$rc" -eq 0 ] && ok "off switch disables the size check" || bad "off switch size" "$out"
CLAUDE_ACCEPTANCE_GATE=off call "$hb" "$(pre "$longgood" "szoff2-$run")"; [ -z "$out" ] && [ "$rc" -eq 0 ] && ok "off switch disables size check for gated type" || bad "off switch size gated" "$out"

# --- evidence per criterion ---
n=0
ev() { n=$((n + 1)); expect "$1" "$hb" "$(pre $'Acceptance check\n'"$2"$'\n\nContext docs: none' "ev$n-$run")" "$3"; }
evr() { jq -r .hookSpecificOutput.permissionDecisionReason <<<"$out"; }
ev "evidence: bare 'met' line sent back" '- tests pass : met' deny
r="$(evr)"; grep -q 'evidence' <<<"$r" && grep -q 'tests pass' <<<"$r" && grep -q 'example' <<<"$r" && grep -q 'npm run test:unit' <<<"$r" && ok "evidence reason names the line and shows an example" || bad "evidence reason" "$r"
ev "evidence: trailing separator with no text sent back" '- tests pass : met :' deny
ev "evidence: bold bare met sent back" '- tests pass : **met**' deny
ev "evidence: bare 'done' sent back" '- tests pass : done' deny
ev "evidence: bare 'yes' sent back" '- tests pass : yes' deny
ev "evidence: checkmark status sent back" '- tests pass : ✓' deny
ev "evidence: table row bare met sent back" '| tests pass | met |' deny
ev "evidence: one bare line among evidenced lines sent back" $'- a : met : ran it, ok\n- b : met' deny
ev "evidence: evidenced line allowed" '- tests pass : met : npm run test:unit -- foo, 14 passed' none
ev "evidence: dash-separated evidence allowed" '- tests pass - met - ran suite, 14 passed' none
ev "evidence: parenthesised evidence allowed" '- tests pass : met (ran suite, 14 passed)' none
ev "evidence: table row with evidence allowed" '| tests pass | met | ran suite |' none
ev "evidence: evidence before the status allowed" '- tests pass : ran suite, 14 passed : met' none
ev "evidence: 'done' with evidence allowed" '- tests pass : done : ran suite, 14 passed' none
ev "evidence: explicit not-met with reason is not an evidence problem" '- tests pass : not met : suite fails on foo' deny
r="$(evr)"; grep -q 'blocks' <<<"$r" && ! grep -q 'no evidence' <<<"$r" && ok "not-met line asks what blocks, not for evidence" || bad "not-met reason" "$r"
ev "evidence: not verified with a reason allowed" '- tests pass : not verified : no database in this sandbox' none
ev "evidence: bare 'not verified' sent back" '- e2e flow : not verified' deny
r="$(evr)"; grep -q 'reason' <<<"$r" && grep -q 'e2e flow' <<<"$r" && grep -q 'not verified :' <<<"$r" && ok "not-verified reason names the line and asks for a reason" || bad "not-verified reason" "$r"
ev "evidence: bare 'unverified' sent back" '- e2e flow : unverified' deny
ev "evidence: bare 'not checked' with trailing separator sent back" '- e2e flow : not checked :' deny
ev "evidence: bold bare not verified sent back" '- e2e flow : **not verified**' deny
ev "evidence: dash-separated bare not verified sent back" '- e2e flow - not verified' deny
ev "evidence: table row bare not verified sent back" '| e2e flow | not verified |' deny
ev "evidence: not verified with reason in parens allowed" '- e2e flow : not verified (needs a seeded stage DB)' none
ev "evidence: unverified with reason allowed" '- e2e flow : unverified : no browser here' none
ev "evidence: not checked with reason allowed" '- e2e flow : not checked : needs a seeded stage DB, not available here' none
# gating still applies: off switch, exempt type, cap
CLAUDE_ACCEPTANCE_GATE=off call "$hb" "$(pre $'Acceptance check\n- a : met\n\nContext docs: none' "evoff-$run")"; [ -z "$out" ] && [ "$rc" -eq 0 ] && ok "evidence: off switch allows bare met" || bad "evidence off switch" "$out"
mkoff() { rm -f "$1"; touch -d "$2" "$1"; }
export CLAUDE_ACCEPTANCE_GATE_OFF_FILE="$HOME/ev-acceptance-gate.off"; mkoff "$CLAUDE_ACCEPTANCE_GATE_OFF_FILE" "1 hour ago"
expect "evidence: fresh off-file allows bare met" "$hb" "$(pre $'Acceptance check\n- a : met\n\nContext docs: none' "evoff2-$run")" none
rm -f "$CLAUDE_ACCEPTANCE_GATE_OFF_FILE"; unset CLAUDE_ACCEPTANCE_GATE_OFF_FILE
expect "evidence: exempt type with bare met allowed" "$hb" "$(pre $'Acceptance check\n- a : met' "evex-$run" Explore)" none
expect "evidence: SubagentStop bare met blocked" "$hb" "$(stp $'Acceptance check\n- a : met\n\nContext docs: none' "evs-$run")" block
id="evcap-$run"; bare=$'Acceptance check\n- a : met\n\nContext docs: none'
expect "evidence: attempt 1 sent back" "$hb" "$(pre "$bare" "$id")" deny
expect "evidence: attempt 2 sent back" "$hb" "$(pre "$bare" "$id")" deny
expect "evidence: attempt 3 passes by the cap" "$hb" "$(pre "$bare" "$id")" none
expect "evidence: evidenced report passes first time" "$hb" "$(pre $'Acceptance check\n- a : met : ran x, ok\n\nContext docs: none' "evok-$run")" none

# --- blocked criterion lines pass the first time (fix 1) ---
n=0
bk() { n=$((n + 1)); expect "$1" "$hb" "$(pre $'Acceptance check\n'"$2"$'\n\nContext docs: none' "bk$n-$run")" "$3"; }
bk "blocked: not met naming its blocker passes" '- PR merged : not met : blocked by merge-gate denial' none
bk "blocked: 'not met, blocked' status passes" '- X : not met, blocked : needs JC approval' none
bk "blocked: blocked status passes" '- deploy : blocked : no prod access' none
bk "blocked: only blocked lines section passes" $'- a : blocked : no access\n- b : blocked by hook denial' none
bk "blocked: blocked line plus met line with evidence passes" $'- a : met : ran x, ok\n- b : not met : blocked by approval' none
bk "blocked: table row passes" '| deploy | not met | blocked by approval |' none
bk "blocked: unmet with blocked reason passes" '- X : unmet : blocked on credentials' none
bk "blocked: bold status passes" '- X : **blocked** : hook denied the merge' none
bk "blocked: BLOCKED upper case passes" '- X : Not Met : BLOCKED by permission prompt' none
bk "blocked: reason words after the status do not count (blocked_users)" '- tests pass : not met : 2 failures in blocked_users test' deny
bk "blocked: 'not blocked by anything' does not count" '- users : not met : 3 failures, not blocked by anything' deny
bk "blocked: 'was blocked earlier' does not count" '- users : not met : was blocked earlier, now failing' deny
bk "blocked: blocked in a later table cell does not count" '| tests | not met | 2 failures | blocked-users |' deny
bk "blocked: criterion text with a separator and 'blocked' does not count" '- API: users blocked from login : not met : 2 failures' deny
bk "blocked: parenthesised 'blocked' in the criterion does not count" '- Step 2 (blocked flow) : not met : 2 failures' deny
bk "blocked: punctuation-only reason sent back" '- X : not met : blocked.' deny
bk "blocked: 'blocked users rejected' before met is a met line (evidence precedes)" '- X : blocked users rejected : met' none
bk "blocked: bare met line mentioning blocked still needs evidence" '- blocked users rejected : met' deny
bk "blocked: 'blocked users rejected' met line with evidence passes" '- X : blocked users rejected : met : ran suite, 3 passed' none
bk "blocked: 'blocked by' inline status passes" '- deploy : blocked by no prod access' none
bk "blocked: not met - blocked by passes" '- X : not met - blocked by approval' none
bk "blocked: not met : blocked : reason passes" '- X : not met : blocked : needs approval' none
bk "blocked: 'not met, blocked' with no reason sent back" '- users : not met, blocked' deny
bk "blocked: 'not met, blocked.' with no reason sent back" '- users: not met, blocked.' deny
bk "blocked: 'not met; blocked' with no reason sent back" '- users : not met; blocked' deny
bk "blocked: not met - blocked by X passes" '- X : not met - blocked by X' none
bk "blocked: not met (blocked by X) passes" '- X : not met (blocked by X)' none
bk "blocked: partially met : blocked by approval passes" '- X : partially met : blocked by approval' none
bk "blocked: plain not met still sent back" '- tests pass : not met : 2 failures' deny
bk "blocked: blocked status with no reason sent back" '- deploy : blocked :' deny
bk "blocked: bare blocked status sent back" '- deploy : blocked' deny
bk "blocked: not met with trailing empty blocked sent back" '- X : not met : blocked :' deny
bk "blocked: unblocked does not count" '- X : not met : unblocked now but failing' deny
bk "blocked: blocked only in the criterion text does not count" '- users blocked from login : not met : 2 failures' deny
bk "blocked: plain not met next to blocked line sent back" $'- a : not met : blocked by approval\n- b : not met : 2 failures' deny
bk "blocked: plain not met first then blocked sent back" $'- b : not met : 2 failures\n- a : blocked : no access' deny
bk "blocked: blocked line next to a bare met sent back for evidence" $'- a : blocked : no access\n- b : met' deny
expect "blocked: SubagentStop passes a blocker line" "$hb" "$(stp $'Acceptance check\n- X : not met : blocked by merge-gate\n\nContext docs: none' "bks1-$run")" none
expect "blocked: SubagentStop still blocks a plain not met" "$hb" "$(stp $'Acceptance check\n- X : not met : 2 failures\n\nContext docs: none' "bks2-$run")" block
CLAUDE_ACCEPTANCE_GATE=off call "$hb" "$(pre $'Acceptance check\n- X : not met : 2 failures\n\nContext docs: none' "bkoff-$run")"; [ -z "$out" ] && ok "blocked: off switch still allows everything" || bad "blocked off switch" "$out"
bk "blocked: unmet message gives the blocked format" '- tests pass : not met : 2 failures' deny
grep -q 'not met : blocked by' <<<"$(evr)" && ok "unmet reason gives the 'not met : blocked by' format" || bad "unmet reason format" "$(evr)"

# --- length and blocked-line limits announced at SubagentStart (fix 2) ---
c="$(CLAUDE_HANDBACK_MAX_CHARS=6000 bash -c 'printf "%s" "$1" | bash "$2"' _ "$(sa "$opted" executor)" "$start" | jq -r .hookSpecificOutput.additionalContext)"
grep -q '6000 characters' <<<"$c" && grep -q 'not met : blocked by' <<<"$c" && grep -q 'Acceptance check' <<<"$c" && ok "executor start: length line from env limit plus blocked form" || bad "executor start limits" "$c"
c="$(CLAUDE_HANDBACK_MAX_CHARS=6000 bash -c 'printf "%s" "$1" | bash "$2"' _ "$(sa "$opted" Explore)" "$start" | jq -r .hookSpecificOutput.additionalContext)"
grep -q '6000 characters' <<<"$c" && grep -q 'read when changing auth' <<<"$c" && ! grep -q 'Acceptance check' <<<"$c" && ! grep -q 'not met' <<<"$c" && ok "exempt start: INDEX plus length line only" || bad "exempt start limits" "$c"
c="$(CLAUDE_HANDBACK_MAX_CHARS=6000 bash -c 'printf "%s" "$1" | bash "$2"' _ "$(sa "$plain" antipattern-sniffer)" "$start" | jq -r .hookSpecificOutput.additionalContext)"
[ "$c" != "" ] && grep -q '6000 characters' <<<"$c" && ! grep -q 'Context docs' <<<"$c" && ok "exempt start in plain repo: length line only" || bad "exempt plain start" "$c"
call "$start" "$(sa "$plain" executor)"; grep -q '4000 characters' <<<"$(ctx_of)" && ok "default limit 4000 announced" || bad "default limit announced" "$(ctx_of)"
call "$start" "$(ss "$plain")"; [ -z "$out" ] && ok "SessionStart plain repo gets no length line" || bad "SessionStart length line" "$out"
call "$start" "$(ss "$opted")"; ! grep -q 'characters' <<<"$(ctx_of)" && ok "SessionStart opted-in gets no length line" || bad "SessionStart opted length"
CLAUDE_ACCEPTANCE_GATE=off call "$start" "$(sa "$plain" executor)"; ! grep -q 'characters' <<<"$(ctx_of)" && ! grep -q 'not met' <<<"$(ctx_of)" && ok "gate off: no length or blocked line for executor" || bad "gate off limits" "$(ctx_of)"
CLAUDE_ACCEPTANCE_GATE=off call "$start" "$(sa "$plain" Explore)"; [ -z "$out" ] && ok "gate off: exempt type in plain repo silent" || bad "gate off exempt" "$out"
CLAUDE_ACCEPTANCE_GATE=off call "$start" "$(sa "$opted" Explore)"; ! grep -q 'characters' <<<"$(ctx_of)" && grep -q 'read when changing auth' <<<"$(ctx_of)" && ok "gate off: exempt type keeps INDEX, no length line" || bad "gate off exempt opted"

# --- fail open: malformed and empty stdin, every script ---
for s in "$start" "$req" "$hb"; do
  n="$(basename "$s")"
  for in in '' 'not json {' '[]' '"str"' '{}'; do
    call "$s" "$in"; [ "$rc" -eq 0 ] && [ -z "$out" ] && ok "$n silent on stdin: ${in:-<empty>}" || bad "$n on stdin '$in'" "rc=$rc out=$out"
  done
  # shared file missing -> built-in fallback, still safe
  iso="$(mktemp -d)"; cp "$s" "$iso/"; call "$iso/$n" 'garbage'; [ "$rc" -eq 0 ] && [ -z "$out" ] && ok "$n safe without shared file" || bad "$n without shared file"
done
iso="$(mktemp -d)"; cp "$req" "$iso/"; call "$iso/require-acceptance-criteria.sh" "$(ag 'x' executor)"
jq -e '.hookSpecificOutput.permissionDecision=="deny"' <<<"$out" >/dev/null 2>&1 && ok "require gate still denies without shared file" || bad "require fallback deny"

# --- acceptance off-file (shared by require-acceptance-criteria, handback-gate, context-docs-start) ---
offd="$HOME/offs"; mkdir -p "$offd"
mkoff() { rm -f "$1"; touch -d "$2" "$1"; }   # FILE "N hours ago" | "N hours"
aoff="$offd/acceptance-gate.off"; export CLAUDE_ACCEPTANCE_GATE_OFF_FILE="$aoff"
badm='no report format'
rm -f "$aoff"
expect "no off-file: Agent without criteria still denied" "$req" "$(ag 'do it' executor)" deny
expect "no off-file: bad handback still sent back" "$hb" "$(pre "$badm" "of0-$run")" deny
mkoff "$aoff" "1 hour ago"
expect "fresh off-file: Agent without criteria allowed" "$req" "$(ag 'do it' executor)" none
expect "fresh off-file: bad handback allowed (PreToolUse)" "$hb" "$(pre "$badm" "of1-$run")" none
expect "fresh off-file: bad SubagentStop allowed" "$hb" "$(stp "$badm" "of2-$run")" none
call "$start" "$(sa "$plain" executor)"; c="$(ctx_of)"
grep -q 'Context docs: updated' <<<"$c" && ! grep -q 'Acceptance check' <<<"$c" && ok "fresh off-file drops acceptance instruction" || bad "fresh off-file start"
mkoff "$aoff" "13 hours ago"
expect "13-hour off-file: Agent without criteria denied" "$req" "$(ag 'do it' executor)" deny
grep -q 'expired' <<<"$(jq -r .hookSpecificOutput.permissionDecisionReason <<<"$out")" && ok "13-hour off-file: require denial says expired" || bad "require expired note"
expect "13-hour off-file: bad handback sent back" "$hb" "$(pre "$badm" "of3-$run")" deny
grep -q 'expired' <<<"$(jq -r .hookSpecificOutput.permissionDecisionReason <<<"$out")" && ok "13-hour off-file: handback reason says expired" || bad "handback expired note"
expect "13-hour off-file: bad SubagentStop blocked" "$hb" "$(stp "$badm" "of4-$run")" block
grep -q 'expired' <<<"$(jq -r .reason <<<"$out")" && ok "13-hour off-file: stop reason says expired" || bad "stop expired note"
call "$start" "$(sa "$plain" executor)"; grep -q 'Acceptance check' <<<"$(ctx_of)" && ok "13-hour off-file keeps acceptance instruction" || bad "stale off-file start"
mkoff "$aoff" "2 hours"
expect "future-dated off-file: Agent without criteria denied" "$req" "$(ag 'do it' executor)" deny
grep -q 'expired' <<<"$(jq -r .hookSpecificOutput.permissionDecisionReason <<<"$out")" && ok "future-dated off-file: says expired" || bad "future expired note"
expect "future-dated off-file: bad handback sent back" "$hb" "$(pre "$badm" "of5-$run")" deny
rm -f "$aoff"
CLAUDE_ACCEPTANCE_GATE=off call "$req" "$(ag 'do it' executor)"; [ -z "$out" ] && ok "env switch still works with no off-file (require)" || bad "env require"
CLAUDE_ACCEPTANCE_GATE=off call "$hb" "$(pre "$badm" "of6-$run")"; [ -z "$out" ] && ok "env switch still works with no off-file (handback)" || bad "env hb"
# shared _gate-common.sh missing: gate stays ON even with a fresh file
mkoff "$aoff" "1 hour ago"
iso="$(mktemp -d)"; cp "$req" "$hb" "$start" "$hooks/_handback-common.sh" "$iso/"
call "$iso/require-acceptance-criteria.sh" "$(ag 'do it' executor)"
jq -e '.hookSpecificOutput.permissionDecision=="deny"' <<<"$out" >/dev/null 2>&1 && ok "no _gate-common.sh: require stays ON with fresh off-file" || bad "require without gate-common"
call "$iso/handback-gate.sh" "$(pre "$badm" "of7-$run")"
jq -e '.hookSpecificOutput.permissionDecision=="deny"' <<<"$out" >/dev/null 2>&1 && ok "no _gate-common.sh: handback stays ON with fresh off-file" || bad "hb without gate-common"
call "$iso/context-docs-start.sh" "$(sa "$plain" executor)"; grep -q 'Acceptance check' <<<"$(ctx_of)" && ok "no _gate-common.sh: start keeps acceptance instruction" || bad "start without gate-common"
# other gates' off-files do not switch this gate off
rm -f "$aoff"
for v in CLAUDE_DELEGATE_GATE_OFF_FILE CLAUDE_WORKTREE_GATE_OFF_FILE CLAUDE_GIT_GUARD_OFF_FILE CLAUDE_PUBLIC_TEXT_GATE_OFF_FILE CLAUDE_SHARED_DB_GATE_OFF_FILE; do mkoff "$offd/$v" "1 hour ago"; export "$v=$offd/$v"; done
expect "other gates' fresh off-files: Agent without criteria still denied" "$req" "$(ag 'do it' executor)" deny
expect "other gates' fresh off-files: bad handback still sent back" "$hb" "$(pre "$badm" "of8-$run")" deny
unset CLAUDE_DELEGATE_GATE_OFF_FILE CLAUDE_WORKTREE_GATE_OFF_FILE CLAUDE_GIT_GUARD_OFF_FILE CLAUDE_PUBLIC_TEXT_GATE_OFF_FILE CLAUDE_SHARED_DB_GATE_OFF_FILE CLAUDE_ACCEPTANCE_GATE_OFF_FILE

echo
echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
