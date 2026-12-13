#!/usr/bin/env bash
# Tests for record-review.sh, _record_review.py and _review_stamp.py: recording a
# code review of the HEAD commit and reading it back (--check). Throwaway repos
# with a local bare origin and a temp HOME; no network.
# Usage: local-hooks/tests/run-record-review-tests.sh   (set TMPDIR to pick the temp location)
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
hooks="$(cd "$here/.." && pwd)"
skills="$(cd "$hooks/../skills" && pwd)"
agents="$(cd "$hooks/../agents" && pwd)"
export PYTHONDONTWRITEBYTECODE=1
export HOME; HOME="$(mktemp -d)"
trap 'rm -rf "$HOME"' EXIT
export GIT_CONFIG_GLOBAL="$HOME/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --global user.name t; git config --global user.email t@example.invalid
git config --global init.defaultBranch main
rr="$hooks/record-review.sh"

pass=0; fail=0
ok()  { pass=$((pass + 1)); echo "ok   - $1"; }
bad() { fail=$((fail + 1)); echo "FAIL - $1${2:+ ($2)}"; }
eq()  { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected [$3], got [$2]"; fi; }

T="$(mktemp -d "$HOME/t.XXXXXX")"; mkdir "$T/rep"
READY='✅ Ready to merge'; COND='⚠️ Merge after addressing must-fix items'; REWORK='❌ Needs rework'
# mkrepo NAME: repo on branch feat with a local bare origin (main) and one code commit.
mkrepo() {
  local n="$1" d="$T/$1"
  git init -q --bare -b main "$T/$n.git"; git init -q -b main "$d"
  seq 1 20 > "$d/a.txt"; git -C "$d" add -A; git -C "$d" commit -qm init
  git -C "$d" remote add origin "$T/$n.git"; git -C "$d" push -q origin main
  git -C "$d" fetch -q origin; git -C "$d" remote set-head origin main >/dev/null
  git -C "$d" checkout -q -b feat; echo b > "$d/code.txt"; git -C "$d" add -A; git -C "$d" commit -qm code
}
# newmain DIR FILE: a commit on main that touches FILE (appends a line), published to origin, then back on feat
newmain() {
  git -C "$1" checkout -q main; echo "$3" >> "$1/$2"; git -C "$1" add -A; git -C "$1" commit -qm "main: $2"
  git -C "$1" push -q origin main; git -C "$1" checkout -q feat; git -C "$1" fetch -q origin
}
# mkreport FILE VERDICT-TEXT [HEAD]: a report in the pr-review local-mode shape
mkreport() {
  { printf '## Code Review — feat (local, vs origin/main)\n\nLooks fine.\n\n**Verdict:** %s\n\n### Findings\n\nNone.\n' "$2"
    if [ -n "${3:-}" ]; then printf '\n<!-- reviewed-head: %s -->\n' "$3"; fi; } > "$1"
}
head_of() { git -C "$1" rev-parse HEAD; }
rev() { bash "$rr" "$@" 2>/dev/null; }   # stdout only
stampf() { echo "$1/.git/claude-reviews/$(head_of "$1").json"; }
rec() {  # DIR VERDICT-TEXT : record with the marker of the current head
  mkreport "$T/rep/r.md" "$2" "$(head_of "$1")"; rev --dir "$1" --report "$T/rep/r.md" --reviewer "second reviewer"
}
code() { "$@" >/dev/null 2>&1; echo $?; }

mkrepo a; a="$T/a"

# --- recording ---
mkreport "$T/rep/ready.md" "$READY" "$(head_of "$a")"
out="$(rev --dir "$a" --report "$T/rep/ready.md" --reviewer "second reviewer")"; rc=$?
eq "ready verdict: exit 0" "$rc" 0
eq "ready verdict: json status recorded, passing true" "$(jq -r '"\(.status) \(.passing)"' <<<"$out")" "recorded true"
[ -f "$(stampf "$a")" ] && ok "stamp written at <git dir>/claude-reviews/<head>.json" || bad "stamp missing"
s="$(stampf "$a")"
eq "stamp head" "$(jq -r .head "$s")" "$(head_of "$a")"
eq "stamp tree" "$(jq -r .tree "$s")" "$(git -C "$a" rev-parse 'HEAD^{tree}')"
eq "stamp base is the merge base with origin/main" "$(jq -r .base "$s")" "$(git -C "$a" rev-parse main)"
eq "stamp verdict" "$(jq -r .verdict "$s")" ready
eq "stamp passing" "$(jq -r .passing "$s")" true
eq "stamp reviewer" "$(jq -r .reviewer "$s")" "second reviewer"
eq "stamp version" "$(jq -r .version "$s")" 1
eq "stamp fingerprint is 64 hex" "$(jq -r .fingerprint "$s" | grep -Ec '^[0-9a-f]{64}$')" 1
eq "stamp report sha256 matches the report" "$(jq -r .report_sha256 "$s")" "$(sha256sum "$T/rep/ready.md" | cut -d' ' -f1)"
eq "stamp says the marker was present" "$(jq -r .marker "$s")" present
eq "stamp has a recorded time" "$(jq -r .ts "$s" | grep -Ec '^[0-9]{4}-[0-9]{2}-[0-9]{2}T')" 1
cmp -s "$T/rep/ready.md" "$a/.git/claude-reviews/$(head_of "$a").report.md" && ok "a copy of the report is stored beside the stamp" || bad "report copy missing or different"
eq "no temp files left in the stamp directory" "$(ls -A "$a/.git/claude-reviews" | grep -c tmp)" 0

# --- --check is read-only and says whether HEAD has a valid review ---
before="$(ls -lA --time-style=full-iso "$a/.git/claude-reviews" | md5sum)"
out="$(rev --check --dir "$a")"; rc=$?
eq "--check on a reviewed head: exit 0" "$rc" 0
eq "--check json valid true" "$(jq -r .valid <<<"$out")" true
eq "--check changes nothing" "$(ls -lA --time-style=full-iso "$a/.git/claude-reviews" | md5sum)" "$before"
mkrepo b; b="$T/b"
out="$(rev --check --dir "$b")"; rc=$?
eq "--check with no review: exit 1" "$rc" 1
eq "--check with no review: reason none" "$(jq -r '"\(.valid) \(.reason)"' <<<"$out")" "false none"
[ ! -e "$b/.git/claude-reviews" ] && ok "--check does not create the stamp directory" || bad "--check created a directory"

# --- verdict forms ---
mkrepo v; v="$T/v"
tryv() {  # NAME LINE EXPECT-VERDICT(ready|conditional|rework|error)
  printf '## Code Review\n\n%s\n\nbody\n' "$2" > "$T/rep/v.md"
  out="$(rev --dir "$v" --report "$T/rep/v.md" --reviewer r)"; rc=$?
  if [ "$3" = error ]; then eq "verdict form: $1" "$rc" 2; else eq "verdict form: $1" "$(jq -r .verdict <<<"$out")" "$3"; fi
}
tryv "bold label, check mark" "**Verdict:** ✅ Ready to merge" ready
tryv "bold label, no mark" "**Verdict:** Ready to merge" ready
tryv "bold label and bold verdict" "**Verdict:** **✅ Ready to merge**" ready
tryv "colon outside the bold" "**Verdict**: ✅ Ready to merge" ready
tryv "plain label" "Verdict: Ready to merge" ready
tryv "lower case" "verdict: ready to merge" ready
tryv "conditional" "**Verdict:** ⚠️ Merge after addressing must-fix items" conditional
tryv "rework" "**Verdict:** ❌ Needs rework" rework
tryv "unknown wording is no verdict" "**Verdict:** Looks good to me" error
tryv "template placeholder is no verdict" "**Verdict:** <one of: ✅ Ready to merge | ⚠️ Merge after addressing must-fix items | ❌ Needs rework>" error
tryv "verdict word inside a sentence is no verdict" "I would say the verdict is Ready to merge" error
printf '## Code Review\n\nbody only\n' > "$T/rep/v.md"
eq "no verdict line: exit 2" "$(code bash "$rr" --dir "$v" --report "$T/rep/v.md" --reviewer r)" 2
printf '**Verdict:** %s\n\ntext\n\nVerdict: %s\n' "$READY" "$REWORK" > "$T/rep/v.md"
eq "two different verdicts: exit 2" "$(code bash "$rr" --dir "$v" --report "$T/rep/v.md" --reviewer r)" 2
printf '**Verdict:** %s\n\ntext\n\nVerdict: ready to merge\n' "$READY" > "$T/rep/v.md"
eq "the same verdict twice is fine" "$(rev --dir "$v" --report "$T/rep/v.md" --reviewer r | jq -r .verdict)" ready
printf '**Verdict:** %s\n\n```\nVerdict: %s\n```\n' "$READY" "$REWORK" > "$T/rep/v.md"
eq "a verdict quoted in a code fence is ignored" "$(rev --dir "$v" --report "$T/rep/v.md" --reviewer r | jq -r .verdict)" ready
mkrepo w; w="$T/w"
printf 'no verdict\n' > "$T/rep/v.md"; rev --dir "$w" --report "$T/rep/v.md" --reviewer r >/dev/null
[ ! -e "$w/.git/claude-reviews" ] && ok "an error writes nothing" || bad "error created files"

# --- reviewed-head marker ---
mkrepo m; m="$T/m"
mkreport "$T/rep/m.md" "$READY" "0123456789012345678901234567890123456789"
out="$(rev --dir "$m" --report "$T/rep/m.md" --reviewer r)"; rc=$?
eq "marker for another commit: exit 2" "$rc" 2
[ ! -e "$m/.git/claude-reviews" ] && ok "marker mismatch writes nothing" || bad "marker mismatch wrote files"
mkreport "$T/rep/m.md" "$READY"
out="$(rev --dir "$m" --report "$T/rep/m.md" --reviewer r)"; rc=$?
eq "no marker: accepted" "$rc" 0
eq "no marker: stored as absent" "$(jq -r .marker "$(stampf "$m")")" absent
mkreport "$T/rep/m.md" "$READY" "$(head_of "$m")"; printf '<!-- reviewed-head: nothex -->\n' >> "$T/rep/m.md"
eq "malformed marker: exit 2" "$(code bash "$rr" --dir "$m" --report "$T/rep/m.md" --reviewer r)" 2
mkreport "$T/rep/m.md" "$READY" "$(head_of "$m")"; printf '<!-- reviewed-head: 0123456789012345678901234567890123456789 -->\n' >> "$T/rep/m.md"
eq "two different markers: exit 2" "$(code bash "$rr" --dir "$m" --report "$T/rep/m.md" --reviewer r)" 2

# --- refusals ---
mkrepo d; d="$T/d"; mkreport "$T/rep/d.md" "$READY" "$(head_of "$d")"
echo more >> "$d/code.txt"
out="$(rev --dir "$d" --report "$T/rep/d.md" --reviewer r)"; rc=$?
eq "tracked change: exit 3" "$rc" 3
eq "tracked change: status dirty" "$(jq -r .status <<<"$out")" dirty
git -C "$d" checkout -q -- code.txt; echo x > "$d/untracked.txt"
eq "untracked file: exit 3" "$(code bash "$rr" --dir "$d" --report "$T/rep/d.md" --reviewer r)" 3
rm "$d/untracked.txt"
[ ! -e "$d/.git/claude-reviews" ] && ok "dirty tree wrote nothing" || bad "dirty tree wrote files"
eq "missing report file: exit 2" "$(code bash "$rr" --dir "$d" --report "$T/rep/nope.md" --reviewer r)" 2
eq "missing reviewer: exit 2" "$(code bash "$rr" --dir "$d" --report "$T/rep/d.md")" 2
eq "blank reviewer: exit 2" "$(code bash "$rr" --dir "$d" --report "$T/rep/d.md" --reviewer '  ')" 2
eq "missing --report: exit 2" "$(code bash "$rr" --dir "$d" --reviewer r)" 2
eq "unknown argument: exit 2" "$(code bash "$rr" --dir "$d" --bogus)" 2
eq "not a directory: exit 2" "$(code bash "$rr" --check --dir "$T/nope")" 2
mkdir "$T/plain"; eq "not a repository: exit 2" "$(code bash "$rr" --check --dir "$T/plain")" 2
git init -q "$T/empty"; eq "no commits: exit 2" "$(code bash "$rr" --check --dir "$T/empty")" 2
mkdir "$d/.git/claude-reviews-x"; ln -s "$d/.git/claude-reviews-x" "$d/.git/claude-reviews"
eq "stamp directory that is a symlink: exit 2" "$(code bash "$rr" --dir "$d" --report "$T/rep/d.md" --reviewer r)" 2
rm "$d/.git/claude-reviews"

# --- non-passing verdicts are recorded, as not passing; they replace an earlier pass for the same head ---
mkrepo n; n="$T/n"
out="$(rec "$n" "$READY")"; eq "pass first" "$(jq -r .passing <<<"$out")" true
out="$(rec "$n" "$REWORK")"; rc=$?
eq "rework recorded: exit 1" "$rc" 1
eq "rework recorded: passing false" "$(jq -r '"\(.status) \(.passing) \(.verdict)"' <<<"$out")" "recorded false rework"
eq "rework replaces the pass for the same head" "$(jq -r .passing "$(stampf "$n")")" false
eq "--check after rework: not passing" "$(rev --check --dir "$n" | jq -r .reason)" not_passing
out="$(rec "$n" "$COND")"; eq "conditional verdict is not passing" "$(jq -r .passing <<<"$out")" false
out="$(rec "$n" "$READY")"; eq "a later pass replaces the rework" "$(rev --check --dir "$n" | jq -r .valid)" true

# --- validity in --check ---
mkrepo c; c="$T/c"; rec "$c" "$READY" >/dev/null
eq "valid review" "$(rev --check --dir "$c" | jq -r .valid)" true
echo more > "$c/code2.txt"; git -C "$c" add -A; git -C "$c" commit -qm more
eq "new commit after the review: stale" "$(rev --check --dir "$c" | jq -r .reason)" stale
git -C "$c" reset -q --hard HEAD~1
eq "back on the reviewed commit: valid again" "$(rev --check --dir "$c" | jq -r .valid)" true
s="$(stampf "$c")"; cp "$s" "$T/s.bak"
printf '{not json' > "$s"
eq "corrupt stamp (not json) is not accepted" "$(rev --check --dir "$c" | jq -r .valid)" false
jq '.version=2' "$T/s.bak" > "$s"
eq "stamp with another version is not accepted" "$(rev --check --dir "$c" | jq -r .valid)" false
jq '.verdict="rework"' "$T/s.bak" > "$s"
eq "stamp whose verdict disagrees with its report is not accepted" "$(rev --check --dir "$c" | jq -r .valid)" false
jq '.passing=false' "$T/s.bak" > "$s"
eq "stamp whose passing flag disagrees with its verdict is not accepted" "$(rev --check --dir "$c" | jq -r .valid)" false
cp "$T/s.bak" "$s"; echo tampered >> "$c/.git/claude-reviews/$(head_of "$c").report.md"
eq "stamp whose report copy was edited is not accepted" "$(rev --check --dir "$c" | jq -r .valid)" false
cp "$T/rep/r.md" "$c/.git/claude-reviews/$(head_of "$c").report.md"; cp "$T/s.bak" "$s"
eq "restored stamp is valid again" "$(rev --check --dir "$c" | jq -r .valid)" true
cp "$s" "$c/.git/claude-reviews/0000000000000000000000000000000000000000.json"
eq "a stamp file named for another head is ignored" "$(rev --check --dir "$c" | jq -r .valid)" true

# --- same changes, new commit: amended message, clean merge or rebase of main ---
mkrepo e; e="$T/e"; rec "$e" "$READY" >/dev/null
git -C "$e" commit -q --amend -m "code, reworded"
out="$(rev --check --dir "$e")"
eq "amended message: valid through the fingerprint" "$(jq -r '"\(.valid) \(.by)"' <<<"$out")" "true fingerprint"
mkrepo f; f="$T/f"; rec "$f" "$READY" >/dev/null
newmain "$f" other.txt x; git -C "$f" merge -q --no-edit origin/main
eq "clean merge of main: valid" "$(rev --check --dir "$f" | jq -r .valid)" true
mkrepo g; g="$T/g"; rec "$g" "$READY" >/dev/null
newmain "$g" other.txt x; git -C "$g" rebase -q origin/main
eq "clean rebase onto main: valid" "$(rev --check --dir "$g" | jq -r .valid)" true

# --- what the fingerprint does not ignore ---
mkrepo ws; ws="$T/ws"; rec "$ws" "$READY" >/dev/null
printf 'b \n' > "$ws/code.txt"; git -C "$ws" commit -qam ws
eq "whitespace-only change is a different diff" "$(rev --check --dir "$ws" | jq -r .reason)" stale
mkrepo md; md="$T/md"; rec "$md" "$READY" >/dev/null
chmod +x "$md/code.txt"; git -C "$md" commit -qam mode
eq "mode-only change is a different diff" "$(rev --check --dir "$md" | jq -r .reason)" stale
mkrepo bin; bin="$T/bin"; head -c 300 /dev/urandom > "$bin/blob.bin"; git -C "$bin" add -A; git -C "$bin" commit -qm blob; rec "$bin" "$READY" >/dev/null
git -C "$bin" commit -q --amend -m "blob, reworded"
eq "binary file in the diff: amended message still valid" "$(rev --check --dir "$bin" | jq -r .valid)" true
head -c 300 /dev/urandom > "$bin/blob.bin"; git -C "$bin" commit -qam "other bytes"
eq "binary content change is a different diff" "$(rev --check --dir "$bin" | jq -r .reason)" stale
# shifted line numbers: main adds a line above the branch's hunk
mkrepo sh; shd="$T/sh"; sed -i '15s/.*/fifteen/' "$shd/a.txt"; git -C "$shd" commit -qam edit15; rec "$shd" "$READY" >/dev/null
git -C "$shd" checkout -q main; sed -i '2i inserted' "$shd/a.txt"; git -C "$shd" commit -qam ins; git -C "$shd" push -q origin main
git -C "$shd" checkout -q feat; git -C "$shd" fetch -q origin; git -C "$shd" merge -q --no-edit origin/main
eq "main shifts the branch's line numbers: needs a new review" "$(rev --check --dir "$shd" | jq -r .reason)" stale
# main changes the same file in a different place below the hunk: the index line differs
mkrepo ix; ix="$T/ix"; sed -i '3s/.*/three/' "$ix/a.txt"; git -C "$ix" commit -qam edit3; rec "$ix" "$READY" >/dev/null
newmain "$ix" a.txt tail; git -C "$ix" merge -q --no-edit origin/main
eq "main edits the same file elsewhere: needs a new review" "$(rev --check --dir "$ix" | jq -r .reason)" stale

# --- a newer non-passing review of the same content wins over an older pass ---
mkrepo nw; nw="$T/nw"; rec "$nw" "$READY" >/dev/null
git -C "$nw" commit -q --amend -m "reworded"; rec "$nw" "$REWORK" >/dev/null
eq "rework recorded on the amended head wins over the pass on the old head" "$(rev --check --dir "$nw" | jq -r .reason)" not_passing
git -C "$nw" commit -q --amend -m "reworded again"
eq "a later amend of the same content is still not passing" "$(rev --check --dir "$nw" | jq -r .reason)" not_passing
rec "$nw" "$READY" >/dev/null
eq "a newer pass for the same content wins over the older rework" "$(rev --check --dir "$nw" | jq -r .valid)" true

# --- unknown base: only the exact head matches ---
git init -q "$T/nb"; echo a > "$T/nb/a.txt"; git -C "$T/nb" add -A; git -C "$T/nb" commit -qm i
rec "$T/nb" "$READY" >/dev/null
eq "no base: stamp stores a null fingerprint" "$(jq -r .fingerprint "$(stampf "$T/nb")")" null
eq "no base: exact head is valid" "$(rev --check --dir "$T/nb" | jq -r .valid)" true
git -C "$T/nb" commit -q --amend -m reworded
eq "no base: amended message needs a new review" "$(rev --check --dir "$T/nb" | jq -r .valid)" false

# --- linked worktree: the stamp lives in the worktree's own git dir ---
mkrepo lw; lw="$T/lw"; git -C "$lw" worktree add -q -b feat2 "$T/lw-wt" HEAD
rec "$T/lw-wt" "$READY" >/dev/null
eq "linked worktree: review valid there" "$(rev --check --dir "$T/lw-wt" | jq -r .valid)" true
eq "linked worktree: stamp is under its own git dir" "$(ls "$lw/.git/worktrees/lw-wt/claude-reviews" | grep -c '\.json$')" 1

# --- skill and agent wording the caller relies on ---
f="$skills/pr-review/SKILL.md"
grep -q 'record-review.sh' "$f" && ok "pr-review: tells the caller how to record a passing review" || bad "pr-review: no record-review.sh"
grep -Eqi 'reviewed-head marker' "$f" && grep -Eqi 'local mode.*(ends|end).*marker|marker.*(ends|last).*local' "$f" \
  && ok "pr-review: local mode ends with the reviewed-head marker" || bad "pr-review: local-mode marker rule missing"
grep -q 'review-missing' "$skills/git-push/SKILL.md" && ok "git-push: review-missing blocker" || bad "git-push: no review-missing"
grep -q 'review-missing' "$agents/git-workflow.md" && ok "git-workflow agent: review-missing" || bad "git-workflow agent: no review-missing"
grep -Eqi 'never review' "$agents/git-workflow.md" && ok "git-workflow agent: never reviews its own push" || bad "git-workflow agent: no self-review rule"
grep -q 'review-missing' "$skills/git-workflow/SKILL.md" && ok "git-workflow skill: review-missing" || bad "git-workflow skill: no review-missing"
grep -q 'record-review.sh' "$skills/pr-converge/SKILL.md" && ok "pr-converge: fix-round push records a review" || bad "pr-converge: no record-review.sh"

echo
echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
