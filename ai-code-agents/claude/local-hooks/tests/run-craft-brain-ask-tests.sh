#!/usr/bin/env bash
# The Craft Stack marker: when Craft asks about the Brain task after a push or a new PR
# (state file brainAsk.push >= 1), brain-task-reminder.sh and brain-pr-ask-gate.sh stay silent
# and the brain-task-sync craft-asks.sh says craft=yes. Anything else keeps the old behaviour.
# Throwaway repos under mktemp -d, a temporary HOME, made-up session ids, no network.
# Usage: local-hooks/tests/run-craft-brain-ask-tests.sh
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
hooks="$(cd "$here/.." && pwd)"
hook="$hooks/domains/craft/PostToolUse/brain-task-reminder.sh"
router="$hooks/hook-router.sh"
gate="$hooks/brain-pr-ask-gate.sh"
asks="$hooks/../plugins/craft-brain/skills/brain-task-sync/craft-asks.sh"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp/home"; mkdir -p "$HOME/.claude"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
unset CLAUDE_BRAIN_TASK_REMINDER CLAUDE_BRAIN_TASK_REMINDER_OFF_FILE CLAUDE_BRAIN_TASK_REMINDER_CONF
unset CLAUDE_BRAIN_PR_ASK CLAUDE_BRAIN_PR_ASK_OFF_FILE XDG_CACHE_HOME CLAUDE_HOOK_ROUTER CLAUDE_HOOK_ROUTER_OFF_FILE
unset CLAUDE_PROJECT_DIR CRAFT_PROJECT_ROOT CLAUDE_CODE_SESSION_ID
pass=0; fail=0
ok()  { pass=$((pass + 1)); echo "ok   - $1"; }
bad() { fail=$((fail + 1)); echo "FAIL - $1"; [ -n "${2:-}" ] && echo "       $2"; }

sid=made-up-session-0001
other=made-up-session-0002
mdir="$HOME/.cache/claude-hooks"
main="$HOME/craftDigital/widgets"; wt="$tmp/wt-widgets"
mkdir -p "$HOME/craftDigital"
git init -q -b main "$main"
git -C "$main" config user.email t@example.invalid; git -C "$main" config user.name t
git -C "$main" commit -q --allow-empty -m base
git -C "$main" remote add origin git@github.com:acme/widgets.git
git -C "$main" worktree add -q -b feat/x "$wt"
git -C "$main" config branch.feat/x.brain-task 4821
plain="$tmp/session-project"; mkdir -p "$plain"

key_of() { printf 'claude:%s' "$1" | sha256sum | cut -c1-32; }
clearstate() { rm -rf "$main/.craft" "$wt/.craft" "$plain/.craft"; }
state() {  # ROOT JSON [SESSION]
  mkdir -p "$1/.craft/runtime"; printf '%s' "$2" > "$1/.craft/runtime/$(key_of "${3:-$sid}").state.json"
}
yes='{"brainAsk":{"push":1,"signal":false}}'

payload() {  # CMD CWD [SESSION]
  jq -nc --arg c "$1" --arg d "$2" --arg s "${3-$sid}" \
    '{hook_event_name:"PostToolUse",tool_name:"Bash",cwd:$d,tool_input:{command:$c},tool_response:{stdout:"",stderr:"",interrupted:false}} + (if $s=="" then {} else {session_id:$s} end)'
}
markers() { find "$mdir" -name 'brain-pr-ask-*.marker' 2>/dev/null | wc -l | tr -d ' '; }
remind() { rm -rf "$mdir"; out="$(printf '%s' "$1" | bash "$hook" 2>&1)"; rc=$?; n="$(markers)"; }
routed() { rm -rf "$mdir"; out="$(printf '%s' "$1" | bash "$router" PostToolUse --budget 60 2>&1)"; rc=$?; n="$(markers)"; }
quiet() { if [ -z "$out" ] && [ "$rc" -eq 0 ] && [ "$n" = 0 ]; then ok "$1"; else bad "$1" "rc=$rc markers=$n out=$out"; fi; }
loud() {  # NAME TEXT MARKERS
  if [ "$rc" -eq 0 ] && grep -qF -- "$2" <<<"$out" && [ "$n" = "$3" ]; then ok "$1"; else bad "$1" "rc=$rc markers=$n (want $3) out=$out"; fi
}
push="git push origin feat/x"; pr="gh pr create --fill"

for run in remind routed; do
  clearstate
  $run "$(payload "$push" "$main")"; quiet "$run: control, ineligible push is silent"
  $run "$(payload "$push" "$wt")"; loud "$run: no state file: push reminds" "Brain task 4821" 0
  $run "$(payload "$pr" "$wt")"; loud "$run: no state file: pr reminds and marks" "Brain task 4821" 1
  state "$wt" "$yes"
  $run "$(payload "$push" "$wt")"; quiet "$run: marker: push silent"
  $run "$(payload "$pr" "$wt")"; quiet "$run: marker: pr silent, no ask marker"
  $run "$(jq -c '. + {agent_type:"git-workflow"}' <<<"$(payload "$pr" "$wt")")"; quiet "$run: marker: git-workflow pr leaves no ask marker"
done
clearstate; state "$wt" "$yes"
remind "$(jq -c '. + {tool_use_id:"tu-1"}' <<<"$(payload "$push" "$wt")")"; quiet "marker: push with a tool id is silent"
[ ! -d "$mdir/brain-reminder-seen" ] && ok "marker: no once-claim left" || bad "once-claim left behind"

# Values that are not the marker: old behaviour
for v in '{"brainAsk":{"signal":true}}' '{"brainAsk":{"push":false}}' '{"brainAsk":{"push":true}}' \
         '{"brainAsk":{"push":"1"}}' '{"brainAsk":{"push":0}}' '{"brainAsk":[1]}' '{"other":1}' '[]' '{bad json' ''; do
  clearstate; state "$wt" "$v"
  remind "$(payload "$pr" "$wt")"; loud "not the marker, pr as before: ${v:-empty file}" "Brain task 4821" 1
done
clearstate; state "$wt" "$yes" "$other"
remind "$(payload "$push" "$wt")"; loud "another session's state file: push reminds" "Brain task 4821" 0
clearstate; state "$wt" "$yes"
remind "$(payload "$push" "$wt" "")"; loud "no session id: push reminds" "Brain task 4821" 0
clearstate; mkdir -p "$wt/.craft/runtime"
f="$wt/.craft/runtime/$(key_of "$sid").state.json"
ln -s "$f" "$f"
remind "$(payload "$push" "$wt")"; loud "symlink loop: push reminds" "Brain task 4821" 0
rm -f "$f"; printf '%s' "$yes" > "$tmp/elsewhere.json"; ln -s "$tmp/elsewhere.json" "$f"
remind "$(payload "$push" "$wt")"; loud "linked state file is not trusted" "Brain task 4821" 0
rm -f "$f"; { printf '%s' '{"brainAsk":{"push":1},"pad":"'; head -c 5000000 /dev/zero | tr '\0' a; printf '"}'; } > "$f"
remind "$(payload "$push" "$wt")"; loud "huge state file: push reminds" "Brain task 4821" 0
rm -f "$f"; mkfifo "$f"
remind "$(payload "$push" "$wt")"; loud "state path is a fifo: push reminds" "Brain task 4821" 0
rm -f "$f"

# Where the state is found
clearstate; state "$plain" "$yes"
CLAUDE_PROJECT_DIR="$plain" remind "$(payload "git -C '$wt' push origin feat/x" "$tmp")"; quiet "CLAUDE_PROJECT_DIR state, push in a linked worktree"
clearstate; state "$main" "$yes"
CLAUDE_PROJECT_DIR="$main" remind "$(payload "git -C '$wt' push origin feat/x" "$main")"; quiet "session project is the main checkout, push in the worktree"
remind "$(payload "$push" "$wt")"; quiet "cwd is the worktree: state found in the main checkout"
clearstate; state "$wt" "$yes"; mkdir -p "$main/sub"
remind "$(payload "git -C '$wt' push origin feat/x" "$main/sub")"; quiet "cwd under the main checkout: state found in a linked worktree"
clearstate; state "$main" "$yes"; mkdir -p "$wt/deep"
remind "$(payload "git -C '$wt/deep' push origin feat/x" "$tmp")"; quiet "repository the command ran in leads to the main checkout"

# Stop gate
mark() {
  rm -rf "$mdir"; mkdir -p "$mdir"
  printf 'state=pending\nsession=%s\nrepo=%s\nbranch=feat/x\nurl=\ntask=4821\nts=%s\n' "$sid" "$wt" "$(date +%s)" > "$mdir/brain-pr-ask-$sid-a.marker"
}
stop() {
  out="$(jq -nc --arg s "$sid" --arg d "$1" '{hook_event_name:"Stop",session_id:$s,cwd:$d,stop_hook_active:false}' | bash "$gate" 2>&1)"; rc=$?
  st="$(sed -n 's/^state=//p' "$mdir/brain-pr-ask-$sid-a.marker" 2>/dev/null)"
}
held() { if [ "$rc" -eq 0 ] && [ -z "$out" ] && [ "$st" = pending ]; then ok "$1"; else bad "$1" "rc=$rc state=$st out=$out"; fi; }
asked() { if [ "$rc" -eq 0 ] && grep -qF '"block"' <<<"$out" && [ "$st" = asked ]; then ok "$1"; else bad "$1" "rc=$rc state=$st out=$out"; fi; }
clearstate; mark; stop "$tmp"; asked "gate: no state file blocks as before"
clearstate; state "$wt" '{"brainAsk":{"signal":true}}'; mark; stop "$tmp"; asked "gate: older engine blocks as before"
clearstate; state "$wt" "$yes" "$other"; mark; stop "$tmp"; asked "gate: another session's state blocks as before"
clearstate; state "$wt" "$yes"; mark; stop "$tmp"; held "gate: marker: silent, pending marker left (found by the marker's repo)"
clearstate; state "$main" "$yes"; mark; stop "$tmp"; held "gate: marker in the main checkout of the marker's repo"
clearstate; state "$plain" "$yes"; mark; stop "$plain"; held "gate: marker found through the payload cwd"
clearstate; state "$plain" "$yes"; mark; CLAUDE_PROJECT_DIR="$plain" stop "$tmp"; held "gate: marker found through CLAUDE_PROJECT_DIR"

# Skill script
ask() { out="$(cd "$2" && CLAUDE_CODE_SESSION_ID="$1" bash "$asks" "$3" 2>&1)"; rc=$?; }
is() { if [ "$out" = "craft=$2" ] && [ "$rc" -eq 0 ]; then ok "$1"; else bad "$1" "rc=$rc out=$out"; fi; }
clearstate; ask "$sid" "$tmp" "$wt"; is "craft-asks: no state file" no
state "$wt" "$yes"
ask "$sid" "$tmp" "$wt"; is "craft-asks: marker in the repo given" yes
ask "" "$tmp" "$wt"; is "craft-asks: empty session id" no
ask "$other" "$tmp" "$wt"; is "craft-asks: other session" no
out="$(cd "$tmp" && bash "$asks" "$wt" 2>&1)"; rc=$?; is "craft-asks: no session id variable" no
clearstate; state "$wt" '{"brainAsk":{"push":"1"}}'; ask "$sid" "$tmp" "$wt"; is "craft-asks: push is a string" no
clearstate; state "$plain" "$yes"
ask "$sid" "$plain" "$wt"; is "craft-asks: state in the shell's own project" yes
out="$(cd "$tmp" && CLAUDE_PROJECT_DIR="$plain" CLAUDE_CODE_SESSION_ID="$sid" bash "$asks" "$wt" 2>&1)"; rc=$?; is "craft-asks: CLAUDE_PROJECT_DIR" yes
grep -q 'craft-asks.sh' "$hooks/../plugins/craft-brain/skills/brain-task-sync/SKILL.md" && ok "SKILL.md calls craft-asks.sh" || bad "SKILL.md does not call craft-asks.sh"

echo; echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
