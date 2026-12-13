#!/usr/bin/env bash
# Payload-driven tests for the review part of checks-gate.sh (REVIEW_MODE): a push
# or `gh pr create` needs a recorded, passing review of HEAD. Throwaway repos with
# a local bare origin, reviews recorded by the real record-review.sh, a temp HOME
# and a temp config file. The commands are fed to the hook as data only.
# Usage: local-hooks/tests/run-checks-gate-review-tests.sh   (set TMPDIR to pick the temp location)
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
hooks="$(cd "$here/.." && pwd)"
export PYTHONDONTWRITEBYTECODE=1
export HOME; HOME="$(mktemp -d)"
trap 'rm -rf "$HOME"' EXIT
mkdir -p "$HOME/.claude"
unset CLAUDE_CHECKS_GATE CHECKS_GATE_TODAY
export GIT_CONFIG_GLOBAL="$HOME/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --global user.name t; git config --global user.email t@example.invalid
git config --global init.defaultBranch main
export CLAUDE_CHECKS_GATE_CONF="$HOME/checks-gate.conf"
gate="bash $hooks/checks-gate.sh"
rc="$hooks/run-checks.sh"; rr="$hooks/record-review.sh"

pass=0; fail=0
ok()  { pass=$((pass + 1)); echo "ok   - $1"; }
bad() { fail=$((fail + 1)); echo "FAIL - $1${2:+ ($2)}"; }
classify() {
  local out; out="$(printf '%s' "$1" | $gate 2>&1)"
  if [ -z "$out" ]; then echo silent
  elif jq -e '.permissionDecision? == null and (.systemMessage|type=="string") and (.hookSpecificOutput|keys)==["additionalContext","hookEventName"] and .hookSpecificOutput.hookEventName=="PreToolUse"' <<<"$out" >/dev/null 2>&1; then echo warn
  elif jq -e '(.hookSpecificOutput|keys)==["hookEventName","permissionDecision","permissionDecisionReason"] and .hookSpecificOutput.permissionDecision=="deny"' <<<"$out" >/dev/null 2>&1; then echo deny
  else echo "other:$out"; fi
}
check() {  # NAME EXPECT PAYLOAD
  local got; got="$(classify "$3")"
  if [ "$got" = "$2" ]; then ok "$1"; else bad "$1" "expected $2, got $got"; fi
}
reason() { printf '%s' "$1" | $gate 2>&1 | jq -r '.hookSpecificOutput.permissionDecisionReason // .systemMessage'; }

T="$(mktemp -d "$HOME/t.XXXXXX")"; mkdir "$T/rep"
elsewhere="$T/elsewhere"; mkdir "$elsewhere"
READY='✅ Ready to merge'; REWORK='❌ Needs rework'
bp() { jq -n --arg c "$1" --arg d "${2:-$elsewhere}" '{tool_name:"Bash",cwd:$d,tool_input:{command:$c}}'; }
push() { bp "${1:-git push origin feat}" "${2:-$p}"; }
# mkrepo NAME [CHECKS]: repo on branch feat, local bare origin (main), one code commit on feat.
mkrepo() {
  local n="$1" d="$T/$1"
  git init -q --bare -b main "$T/$n.git"; git init -q -b main "$d"
  seq 1 20 > "$d/a.txt"
  if [ -n "${2:-}" ]; then mkdir -p "$d/.claude"; printf '%s\n' "$2" > "$d/.claude/git-checks"; fi
  git -C "$d" add -A; git -C "$d" commit -qm init
  git -C "$d" remote add origin "$T/$n.git"; git -C "$d" push -q origin main
  git -C "$d" fetch -q origin; git -C "$d" remote set-head origin main >/dev/null
  git -C "$d" checkout -q -b feat; echo b > "$d/code.txt"; git -C "$d" add -A; git -C "$d" commit -qm code
}
newmain() {  # DIR FILE LINE: a commit on main touching FILE, published, back on feat
  git -C "$1" checkout -q main; echo "$3" >> "$1/$2"; git -C "$1" add -A; git -C "$1" commit -qm "main: $2"
  git -C "$1" push -q origin main; git -C "$1" checkout -q feat; git -C "$1" fetch -q origin
}
mkreport() {  # FILE VERDICT [HEAD]
  { printf '## Code Review — feat (local, vs origin/main)\n\nok.\n\n**Verdict:** %s\n\n### Findings\n\nNone.\n' "$2"
    if [ -n "${3:-}" ]; then printf '\n<!-- reviewed-head: %s -->\n' "$3"; fi; } > "$1"
}
rec() {  # DIR VERDICT
  mkreport "$T/rep/r.md" "$2" "$(git -C "$1" rev-parse HEAD)"
  bash "$rr" --dir "$1" --report "$T/rep/r.md" --reviewer "second reviewer" >/dev/null 2>&1
}
stamp() { bash "$rc" --dir "$1" >/dev/null 2>&1; }
conf() { printf 'MODE=%s\nREVIEW_MODE=%s\n' "$1" "$2" > "$CLAUDE_CHECKS_GATE_CONF"; }
conf_review_only() { printf 'REVIEW_MODE=%s\n' "$1" > "$CLAUDE_CHECKS_GATE_CONF"; }
short() { git -C "$1" rev-parse HEAD | cut -c1-10; }

mkrepo p ""; p="$T/p"            # no checks configured
mkrepo pc "true"; pc="$T/pc"     # one check

# --- the mode switch ---
conf deny off
check "REVIEW_MODE=off, no review: silent" silent "$(push)"
conf deny deny
check "REVIEW_MODE=deny, no review: denied" deny "$(push)"
msg="$(reason "$(push)")"
case "$msg" in *"no recorded review of $(short "$p")"*pr-review*record-review.sh*) ok "message names the short sha, says none, and gives the fix";; *) bad "no-review message" "$msg";; esac
case "$msg" in *"CLAUDE_CHECKS_GATE=off"*) ok "deny message keeps the escape hatch";; *) bad "escape hatch missing" "$msg";; esac
conf deny warn
check "REVIEW_MODE=warn, no review: warns" warn "$(push)"
rm -f "$CLAUDE_CHECKS_GATE_CONF"; printf 'MODE=deny\n' > "$CLAUDE_CHECKS_GATE_CONF"
check "REVIEW_MODE absent, no checks: silent as before" silent "$(push)"
check "REVIEW_MODE absent, no checks: gh pr create silent as before" silent "$(bp 'gh pr create --title x' "$p")"
rm -f "$CLAUDE_CHECKS_GATE_CONF"
check "no config file at all, no checks: silent as before" silent "$(push)"
conf deny bogus
check "unrecognised REVIEW_MODE value acts as warn" warn "$(push)"
msg="$(reason "$(push)")"
case "$msg" in *bogus*) ok "bad value: the message says the value is not understood";; *) bad "bad value message" "$msg";; esac
conf deny ""
check "empty REVIEW_MODE value acts as warn" warn "$(push)"
conf deny DENY
check "REVIEW_MODE value is case-insensitive" deny "$(push)"

# --- reviews ---
conf deny deny
rec "$p" "$READY"
check "passing review for HEAD: silent" silent "$(push)"
check "passing review: gh pr create silent" silent "$(bp 'gh pr create --title x' "$p")"
echo more > "$p/more.txt"; git -C "$p" add -A; git -C "$p" commit -qm more
check "new commit after the review: denied" deny "$(push)"
msg="$(reason "$(push)")"
case "$msg" in *"does not cover $(short "$p")"*) ok "stale message names the new short sha";; *) bad "stale message" "$msg";; esac
git -C "$p" reset -q --hard HEAD~1
check "reset to the reviewed commit: silent again" silent "$(push)"
git -C "$p" commit -q --amend -m "code, reworded"
check "amended message only: silent (same diff)" silent "$(push)"

mkrepo nr ""; nr="$T/nr"; rec "$nr" "$REWORK"
check "Needs rework: denied" deny "$(push 'git push origin feat' "$nr")"
msg="$(reason "$(push 'git push origin feat' "$nr")")"
case "$msg" in *"not passing"*) ok "not-passing message";; *) bad "not passing message" "$msg";; esac
rec "$nr" "$READY"; check "pass after rework: silent" silent "$(push 'git push origin feat' "$nr")"
rec "$nr" "$REWORK"; check "rework recorded after a pass: denied" deny "$(push 'git push origin feat' "$nr")"
mkrepo nx ""; nx="$T/nx"; rec "$nx" "$READY"; git -C "$nx" commit -q --amend -m reworded; rec "$nx" "$REWORK"
check "rework on the amended head beats the older pass: denied" deny "$(push 'git push origin feat' "$nx")"

# --- the same changes on a new base, and changes that are not the same ---
mkrepo cm ""; cm="$T/cm"; rec "$cm" "$READY"; newmain "$cm" other.txt x; git -C "$cm" merge -q --no-edit origin/main
check "clean merge of main: silent" silent "$(push 'git push origin feat' "$cm")"
mkrepo rb ""; rb="$T/rb"; rec "$rb" "$READY"; newmain "$rb" other.txt x; git -C "$rb" rebase -q origin/main
check "clean rebase onto main: silent" silent "$(push 'git push origin feat' "$rb")"
mkrepo sh ""; shd="$T/sh"; sed -i '15s/.*/fifteen/' "$shd/a.txt"; git -C "$shd" commit -qam e15; rec "$shd" "$READY"
git -C "$shd" checkout -q main; sed -i '2i inserted' "$shd/a.txt"; git -C "$shd" commit -qam ins; git -C "$shd" push -q origin main
git -C "$shd" checkout -q feat; git -C "$shd" fetch -q origin; git -C "$shd" merge -q --no-edit origin/main
check "merge of main that changes the branch's diff: denied" deny "$(push 'git push origin feat' "$shd")"
mkrepo ws ""; ws="$T/ws"; rec "$ws" "$READY"; printf 'b \n' > "$ws/code.txt"; git -C "$ws" commit -qam ws
check "whitespace-only change after the review: denied" deny "$(push 'git push origin feat' "$ws")"
mkrepo md ""; md="$T/md"; rec "$md" "$READY"; chmod +x "$md/code.txt"; git -C "$md" commit -qam mode
check "mode-only change after the review: denied" deny "$(push 'git push origin feat' "$md")"

# --- stamps the gate must not accept ---
mkrepo cs ""; cs="$T/cs"; rec "$cs" "$READY"; f="$cs/.git/claude-reviews/$(git -C "$cs" rev-parse HEAD).json"
printf '{broken' > "$f"
check "corrupt review stamp: denied" deny "$(push 'git push origin feat' "$cs")"
rec "$cs" "$READY"; jq '.verdict="rework"' "$f" > "$T/x" && mv "$T/x" "$f"
check "hand-edited review stamp: denied" deny "$(push 'git push origin feat' "$cs")"
mkrepo wh ""; wh="$T/wh"; rec "$wh" "$READY"; jq '.head="0000000000000000000000000000000000000000"' "$wh/.git/claude-reviews/$(git -C "$wh" rev-parse HEAD).json" > "$T/x"
cp "$T/x" "$wh/.git/claude-reviews/$(git -C "$wh" rev-parse HEAD).json"
check "review stamp naming another head: denied" deny "$(push 'git push origin feat' "$wh")"

# --- exemptions ---
mkrepo dc ""; dc="$T/dc"; git -C "$dc" reset -q --hard HEAD~1; echo '# d' > "$dc/README.md"; git -C "$dc" add -A; git -C "$dc" commit -qm docs
check "docs-only branch needs no review" silent "$(push 'git push origin feat' "$dc")"
mkrepo mx ""; mx="$T/mx"; echo '# d' > "$mx/README.md"; git -C "$mx" add -A; git -C "$mx" commit -qm docs
check "code plus docs still needs a review" deny "$(push 'git push origin feat' "$mx")"
mkrepo em ""; em="$T/em"; git -C "$em" reset -q --hard HEAD~1
check "empty branch diff with a known base: silent" silent "$(push 'git push origin feat' "$em")"
git init -q "$T/nb"; echo a > "$T/nb/a.txt"; git -C "$T/nb" add -A; git -C "$T/nb" commit -qm i
check "no base: not exempt, needs a review" deny "$(push 'git push origin main' "$T/nb")"
check "dry run exempt" silent "$(push 'git push --dry-run origin feat')"
check "delete exempt" silent "$(push 'git push origin --delete old')"
check "tags-only exempt" silent "$(push 'git push --tags')"
check "another ref exempt" silent "$(push 'git push origin other:other')"
check "unrelated git command ignored" silent "$(push 'git status')"
CLAUDE_CHECKS_GATE=off check "CLAUDE_CHECKS_GATE=off turns the review part off" silent "$(push 'git push origin feat' "$nr")"
check "bare push judged" deny "$(push 'git push' "$nr")"
check "gh pr create judged" deny "$(bp 'gh pr create --title x' "$nr")"
check "cd <repo> && gh pr create judged" deny "$(bp "cd $nr && gh pr create --title x")"
mkrepo gr ""; gr="$T/gr"; git -C "$gr" remote set-url origin https://github.com/acme/widgets.git
check "gh pr create --repo <other repo> exempt" silent "$(bp 'gh pr create --repo public/widgets --title x' "$gr")"
check "gh pr create --repo <own repo> judged" deny "$(bp 'gh pr create --repo acme/widgets --title x' "$gr")"

# --- repos with checks: both parts ---
stamp "$pc"
check "checks stamped, no review: denied for the review" deny "$(push 'git push origin feat' "$pc")"
msg="$(reason "$(push 'git push origin feat' "$pc")")"
case "$msg" in *"no recorded review"*) ok "the reason is the review";; *) bad "review reason" "$msg";; esac
case "$msg" in *"no passing check record"*) bad "check record wrongly reported" "$msg";; *) ok "the check part is satisfied and not mentioned";; esac
rec "$pc" "$READY"
check "checks stamped and review recorded: silent" silent "$(push 'git push origin feat' "$pc")"
mkrepo both "true"; both="$T/both"
msg="$(reason "$(push 'git push origin feat' "$both")")"
case "$msg" in *"no passing check record"*review*) ok "both missing: one message carries both reasons";; *) bad "both reasons" "$msg";; esac
conf warn deny
check "MODE=warn with REVIEW_MODE=deny, review missing: denied" deny "$(push 'git push origin feat' "$nr")"
check "MODE=warn with REVIEW_MODE=deny, both missing: denied" deny "$(push 'git push origin feat' "$both")"
stamp "$both"; rec "$both" "$READY"; git -C "$both" commit -q --amend -m reworded
check "MODE=warn with REVIEW_MODE=deny, only the check part missing: warns" warn "$(push 'git push origin feat' "$both")"
conf deny warn
mkrepo ck "true"; ck="$T/ck"; stamp "$ck"
check "MODE=deny with REVIEW_MODE=warn, only the review missing: warns" warn "$(push 'git push origin feat' "$ck")"
mkrepo ck2 "true"; ck2="$T/ck2"; rec "$ck2" "$READY"
check "MODE=deny with REVIEW_MODE=warn, only the check part missing: denied" deny "$(push 'git push origin feat' "$ck2")"
mkrepo ck3 "true"; ck3="$T/ck3"
check "MODE=deny with REVIEW_MODE=warn, both missing: denied" deny "$(push 'git push origin feat' "$ck3")"
printf 'MODE=warn\nDENY_AFTER=2026-12-01\nREVIEW_MODE=warn\n' > "$CLAUDE_CHECKS_GATE_CONF"
CHECKS_GATE_TODAY=2026-12-02 check "DENY_AFTER applies to the check part only" deny "$(push 'git push origin feat' "$ck2")"
CHECKS_GATE_TODAY=2026-12-02 check "DENY_AFTER does not make the review part deny" warn "$(push 'git push origin feat' "$ck")"
CHECKS_GATE_TODAY=2026-11-30 check "before DENY_AFTER both warn" warn "$(push 'git push origin feat' "$ck3")"

# --- unknown directory ---
conf_review_only deny
check "unknown directory, only REVIEW_MODE=deny: denied" deny "$(bp 'cd "$W" && git push origin feat')"
conf_review_only warn
check "unknown directory, REVIEW_MODE=warn and MODE default: warns" warn "$(bp 'cd "$W" && git push origin feat')"
conf deny off
check "unknown directory, MODE=deny and REVIEW_MODE=off: denied as before" deny "$(bp 'cd "$W" && git push origin feat')"
conf warn off
check "unknown directory, both off or warn: warns as before" warn "$(bp 'cd "$W" && git push origin feat')"
conf_review_only deny
check "gh pr create in an unknown directory, only REVIEW_MODE=deny: denied" deny "$(bp 'cd "$W" && gh pr create --title x')"

# --- linked worktree ---
conf deny deny
mkrepo lw ""; lw="$T/lw"; git -C "$lw" worktree add -q -b feat2 "$T/lw-wt" HEAD
check "linked worktree, no review: denied" deny "$(push 'git push origin feat2' "$T/lw-wt")"
rec "$T/lw-wt" "$READY"
check "linked worktree, review recorded there: silent" silent "$(push 'git push origin feat2' "$T/lw-wt")"
check "the main checkout has its own review state: denied" deny "$(push 'git push origin feat' "$lw")"

# --- read-only ---
snap() { for d in p nr cm sh pc both; do echo "$d $(git -C "$T/$d" rev-parse HEAD) $(git -C "$T/$d" status --porcelain | md5sum) $(ls -lA --time-style=full-iso "$T/$d/.git/claude-reviews" 2>/dev/null | md5sum)"; done; }
before="$(snap)"
for i in 1 2 3; do printf '%s' "$(push)" | $gate >/dev/null; printf '%s' "$(push 'git push origin feat' "$cm")" | $gate >/dev/null; done
[ "$before" = "$(snap)" ] && ok "the gate changes no repository and no review stamp" || bad "repo or stamp state changed"
[ -z "$(find "$hooks" -name __pycache__ -o -name '*.pyc' | head -1)" ] && ok "no bytecode written next to the hooks" || bad "bytecode written"

echo
echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
