#!/usr/bin/env bash
# Payload-driven tests for brain-pr-ask-gate.sh (Stop). Temp HOME, hand-written markers
# in the format brain-task-reminder.sh writes, no network, no database.
# Usage: local-hooks/tests/run-brain-pr-ask-gate-tests.sh
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
hooks="$(cd "$here/.." && pwd)"
gate="$hooks/brain-pr-ask-gate.sh"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp/home"; mkdir -p "$HOME/.claude"
unset CLAUDE_BRAIN_PR_ASK CLAUDE_BRAIN_PR_ASK_OFF_FILE XDG_CACHE_HOME
mdir="$HOME/.cache/claude-hooks"; mkdir -p "$mdir"
pass=0; fail=0
ok()  { pass=$((pass + 1)); echo "ok   - $1"; }
bad() { fail=$((fail + 1)); echo "FAIL - $1${2:+ ($2)}"; }

stop() { jq -nc --arg s "$1" --arg a "${2:-false}" '{hook_event_name:"Stop",session_id:$s,cwd:"/tmp",stop_hook_active:($a=="true")}'; }
mark() {  # SESSION NAME BRANCH URL [TASK]
  printf 'state=pending\nsession=%s\nrepo=/tmp/r\nbranch=%s\nurl=%s\ntask=%s\nts=%s\n' "$1" "$3" "$4" "${5:-none}" "$(date +%s)" > "$mdir/brain-pr-ask-$1-$2.marker"
}
run() { out="$(printf '%s' "$1" | bash "$gate" 2>&1)"; rc=$?; }
silent() { if [ -z "$out" ] && [ "$rc" -eq 0 ]; then ok "$1"; else bad "$1" "rc=$rc out=$out"; fi; }
blocks() { if [ "$rc" -eq 0 ] && jq -e '.decision=="block" and (.reason|length>0)' <<<"$out" >/dev/null 2>&1; then ok "$1"; else bad "$1" "rc=$rc out=$out"; fi; }
state_of() { sed -n 's/^state=//p' "$mdir/brain-pr-ask-$1-$2.marker"; }

mark s1 a feat/x https://github.com/acme/w/pull/12 4821
run "$(stop s1)"; blocks "pending marker blocks"
reason="$(jq -r .reason <<<"$out")"
for w in feat/x https://github.com/acme/w/pull/12 'was already asked about this PR' 'end the turn' 'brain-task-sync find' 'Do you want us to update Brain task' 'owned by someone else' 'no Brain project'; do
  grep -qF -- "$w" <<<"$reason" && ok "reason mentions: $w" || bad "reason mentions: $w" "$reason"
done
[ "$(state_of s1 a)" = asked ] && ok "marker flipped to asked" || bad "marker flipped" "$(state_of s1 a)"
run "$(stop s1)"; silent "next Stop is silent"
mark s2 a feat/y ""
run "$(stop s2 true)"; silent "stop_hook_active is silent"
[ "$(state_of s2 a)" = pending ] && ok "stop_hook_active leaves marker pending" || bad "stop_hook_active flips" "$(state_of s2 a)"
run "$(jq -c '. + {agent_id:"ag1"}' <<<"$(stop s2)")"; silent "agent_id payload is silent"
[ "$(state_of s2 a)" = pending ] && ok "agent_id leaves marker pending" || bad "agent_id flips"
run "$(stop other-session)"; silent "no marker for the session is silent"
run "$(jq -c '.hook_event_name="SubagentStop"' <<<"$(stop s2)")"; silent "other event is silent"
mark s3 a feat/a u1; mark s3 b feat/b u2
run "$(stop s3)"; blocks "two markers: one block"
grep -qF feat/a <<<"$out" && grep -qF feat/b <<<"$out" && ok "one block names both PRs" || bad "both PRs named" "$out"
run "$(stop s3)"; silent "two markers: next Stop silent"
printf 'garbage\n\0\xff' > "$mdir/brain-pr-ask-s4-a.marker"
run "$(stop s4)"; silent "corrupt marker exits 0 silently"
: > "$mdir/brain-pr-ask-s4-b.marker"
run "$(stop s4)"; silent "empty marker exits 0 silently"
run 'not json'; silent "bad payload exits 0 silently"
run ''; silent "empty payload exits 0 silently"
mark s5 a feat/z u
CLAUDE_BRAIN_PR_ASK=off run "$(stop s5)"; silent "env off switch is silent"
out="$(CLAUDE_BRAIN_PR_ASK=off bash "$gate" <<<"$(stop s5)" 2>&1)"; rc=$?; [ -z "$out" ] && [ "$(state_of s5 a)" = pending ] && ok "env off leaves marker pending" || bad "env off"
touch "$HOME/.claude/brain-pr-ask.off"
run "$(stop s5)"; silent "fresh off-file is silent"
touch -d '13 hours ago' "$HOME/.claude/brain-pr-ask.off"
run "$(stop s5)"; blocks "expired off-file is ignored"
rm -f "$HOME/.claude/brain-pr-ask.off"
mark old a feat/old u; touch -d '8 days ago' "$mdir/brain-pr-ask-old-a.marker"
mark new a feat/new u
run "$(stop zzz)"
[ ! -e "$mdir/brain-pr-ask-old-a.marker" ] && [ -e "$mdir/brain-pr-ask-new-a.marker" ] && ok "markers older than 7 days pruned, fresh kept" || bad "pruning"
mark s6 a feat/q u
bin="$tmp/bin"; mkdir -p "$bin"
for t in bash cat dirname readlink; do ln -s "$(command -v $t)" "$bin/$t"; done   # no python3
out="$(stop s6 | PATH="$bin" "$(command -v bash)" "$gate" 2>&1)"; rc=$?; silent "missing python3 exits 0 silently"
[ "$(state_of s6 a)" = pending ] && ok "missing python3 leaves marker pending" || bad "missing python3 flips" "$(state_of s6 a)"
out="$(stop s6 | PATH="$bin" "$(command -v bash)" "$gate" 2>&1)"; [ ! -e "$bin/python3" ] && ok "test PATH has no python3"

echo; echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
