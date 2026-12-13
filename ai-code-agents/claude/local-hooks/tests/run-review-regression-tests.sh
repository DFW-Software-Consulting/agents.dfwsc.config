#!/usr/bin/env bash
# Regression cases for the review part of checks-gate.sh and record-review.sh found in
# review: a record without a fingerprint key, an unrecognised Verdict line, a missing
# _review_stamp.py, and a fingerprint that cannot be computed. Throwaway repos, local bare
# origin, temp HOME. Commands go to the hook as data only.
# Usage: local-hooks/tests/run-review-regression-tests.sh   (set TMPDIR to pick the temp location)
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
gate="bash $hooks/checks-gate.sh"; rr="$hooks/record-review.sh"
realgit="$(command -v git)"

pass=0; fail=0
ok()  { pass=$((pass + 1)); echo "ok   - $1"; }
bad() { fail=$((fail + 1)); echo "FAIL - $1${2:+ ($2)}"; }
cls() {  # GATE PAYLOAD -> silent | warn | deny
  local out; out="$(printf '%s' "$2" | $1 2>&1)"
  if [ -z "$out" ]; then echo silent
  elif jq -e '.hookSpecificOutput.permissionDecision=="deny"' <<<"$out" >/dev/null 2>&1; then echo deny
  elif jq -e '.systemMessage|type=="string"' <<<"$out" >/dev/null 2>&1; then echo warn
  else echo "other:$out"; fi
}
check() { local got; got="$(cls "$gate" "$3")"; if [ "$got" = "$2" ]; then ok "$1"; else bad "$1" "expected $2, got $got"; fi; }
msgof() { printf '%s' "$2" | $1 2>&1 | jq -r '.hookSpecificOutput.permissionDecisionReason // .systemMessage'; }

T="$(mktemp -d "$HOME/t.XXXXXX")"; mkdir "$T/rep"
READY='✅ Ready to merge'
bp() { jq -n --arg c "$1" --arg d "$2" '{tool_name:"Bash",cwd:$d,tool_input:{command:$c}}'; }
mkrepo() {  # NAME CHECKS
  local n="$1" d="$T/$1"
  git init -q --bare -b main "$T/$n.git"; git init -q -b main "$d"
  seq 1 20 > "$d/a.txt"
  if [ -n "${2:-}" ]; then mkdir -p "$d/.claude"; printf '%s\n' "$2" > "$d/.claude/git-checks"; fi
  git -C "$d" add -A; git -C "$d" commit -qm init
  git -C "$d" remote add origin "$T/$n.git"; git -C "$d" push -q origin main
  git -C "$d" fetch -q origin; git -C "$d" remote set-head origin main >/dev/null
  git -C "$d" checkout -q -b feat; echo b > "$d/code.txt"; git -C "$d" add -A; git -C "$d" commit -qm code
}
mkreport() { printf '## Code Review\n\n**Verdict:** %s\n\n<!-- reviewed-head: %s -->\n' "$2" "$3" > "$1"; }
rec() { mkreport "$T/rep/r.md" "$2" "$(git -C "$1" rev-parse HEAD)"; bash "$rr" --dir "$1" --report "$T/rep/r.md" --reviewer rv >/dev/null 2>&1; }
conf() { printf 'MODE=%s\nREVIEW_MODE=%s\n' "$1" "$2" > "$CLAUDE_CHECKS_GATE_CONF"; }

# 1. a record without a fingerprint key must not turn the gate into a silent allow
mkrepo k "true"; k="$T/k"; rec "$k" "$READY"
f="$k/.git/claude-reviews/$(git -C "$k" rev-parse HEAD).json"
jq 'del(.fingerprint)' "$f" > "$T/x" && mv "$T/x" "$f"
echo more > "$k/more.txt"; git -C "$k" add -A; git -C "$k" commit -qm more   # no check stamp, no valid review
conf deny deny
check "record without fingerprint key, checks missing, MODE=deny: still denied" deny "$(bp 'git push origin feat' "$k")"
case "$(msgof "$gate" "$(bp 'git push origin feat' "$k")")" in *"check record"*) ok "the check-record reason is still in the message";; *) bad "check reason lost";; esac
conf deny off
check "same repo, REVIEW_MODE=off: denied for the missing check record as before" deny "$(bp 'git push origin feat' "$k")"
out="$(bash "$rr" --check --dir "$k" 2>/dev/null)"
[ "$(jq -r .valid <<<"$out" 2>/dev/null)" = false ] && ok "--check on such a record answers not valid, no crash" || bad "--check crashed" "$out"
# a record whose fields have the wrong types is not a record either
rec "$k" "$READY"; jq '.fingerprint=5' "$f" > "$T/x" && mv "$T/x" "$f"
conf deny deny; check "record with a non-string fingerprint: denied" deny "$(bp 'git push origin feat' "$k")"

# 2. a Verdict line with an unrecognised value is refused, never ignored
mkrepo v ""; v="$T/v"; h="$(git -C "$v" rev-parse HEAD)"
printf '## Code Review\n\n**Verdict:** ❌ Needs rework (two blockers)\n\nQuoted:\n\n- Verdict: Ready to merge\n\n<!-- reviewed-head: %s -->\n' "$h" > "$T/rep/p.md"
out="$(bash "$rr" --dir "$v" --report "$T/rep/p.md" --reviewer rv 2>/dev/null)"; rc=$?
[ "$rc" = 2 ] && ok "verdict line with trailing text beside a quoted ready line: refused (exit 2)" || bad "not refused" "rc=$rc $out"
[ ! -e "$v/.git/claude-reviews" ] && ok "nothing written" || bad "wrote a record"
printf '## Code Review\n\n**Verdict:** ✅ Ready to merge\n\n```\nVerdict: anything at all\n```\n' > "$T/rep/p.md"
[ "$(bash "$rr" --dir "$v" --report "$T/rep/p.md" --reviewer rv 2>/dev/null | jq -r .verdict)" = ready ] && ok "an odd Verdict line inside a code fence is still ignored" || bad "fence case"

# 3. a hooks copy without _review_stamp.py: visible, and a denial in REVIEW_MODE=deny
cp -r "$hooks" "$T/hooks2"; rm -f "$T/hooks2/_review_stamp.py"; gate2="bash $T/hooks2/checks-gate.sh"
mkrepo m ""; m="$T/m"
conf deny deny
[ "$(cls "$gate2" "$(bp 'git push origin feat' "$m")")" = deny ] && ok "_review_stamp.py missing, REVIEW_MODE=deny: denied" || bad "missing module: not denied"
case "$(msgof "$gate2" "$(bp 'git push origin feat' "$m")")" in *_review_stamp.py*REVIEW_MODE*) ok "message names the fault and REVIEW_MODE as the way out";; *) bad "fault message";; esac
conf deny warn
[ "$(cls "$gate2" "$(bp 'git push origin feat' "$m")")" = warn ] && ok "_review_stamp.py missing, REVIEW_MODE=warn: warns" || bad "missing module in warn mode"
conf deny off
[ "$(cls "$gate2" "$(bp 'git push origin feat' "$m")")" = silent ] && ok "_review_stamp.py missing, REVIEW_MODE=off: silent" || bad "off mode reached the fault"
rm -f "$CLAUDE_CHECKS_GATE_CONF"; printf 'MODE=deny\n' > "$CLAUDE_CHECKS_GATE_CONF"
[ "$(cls "$gate2" "$(bp 'git push origin feat' "$m")")" = silent ] && ok "_review_stamp.py missing, REVIEW_MODE absent: silent as before" || bad "absent mode reached the fault"
mkrepo mc "true"
conf deny deny
[ "$(cls "$gate2" "$(bp 'git push origin feat' "$T/mc")")" = deny ] && ok "_review_stamp.py missing, checks missing, MODE=deny: denied" || bad "check denial lost"

# 4. a fingerprint that cannot be computed is reported as that, not as a changed branch
mkrepo fp ""; fpd="$T/fp"; rec "$fpd" "$READY"; git -C "$fpd" commit -q --amend -m reworded
mkdir "$T/stub"; printf '#!/bin/sh\ncase "$*" in *--binary*) exit 1;; esac\nexec %s "$@"\n' "$realgit" > "$T/stub/git"; chmod +x "$T/stub/git"
conf deny deny
check "amended head, fingerprint computed: allowed" silent "$(bp 'git push origin feat' "$fpd")"
payload="$(bp 'git push origin feat' "$fpd")"
[ "$(PATH="$T/stub:$PATH" cls "$gate" "$payload")" = deny ] && ok "fingerprint cannot be computed: denied" || bad "not denied"
msg="$(PATH="$T/stub:$PATH" msgof "$gate" "$payload")"
case "$msg" in *"could not be computed"*"exact commit"*) ok "message says so and that re-recording on the exact head fixes it";; *) bad "fingerprint message" "$msg";; esac
case "$msg" in *"changed since"*) bad "still says the branch changed" "$msg";; *) ok "message does not claim the branch changed";; esac

# 5. wording: a merge or rebase of main keeps a review only when main left the branch's files alone
case "$(msgof "$gate" "$(bp 'git push origin feat' "$T/m")")" in *"none of the files this branch changed"*) ok "denial message states the merge/rebase condition";; *) bad "denial wording";; esac
grep -q 'none of the files the branch changed' "$hooks/checks-gate.sh" && ok "checks-gate.sh header states the condition" || bad "header wording"

echo
echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
