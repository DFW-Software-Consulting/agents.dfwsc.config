#!/usr/bin/env bash
# Tests for behavior-doc-reminder.sh through its payload seam, in throwaway
# repositories with a temporary HOME. Needs bash, git and jq.
# Usage: local-hooks/tests/run-behavior-doc-reminder-tests.sh
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
hook="$here/../behavior-doc-reminder.sh"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp/home"; mkdir -p "$HOME"
export GIT_CONFIG_GLOBAL="$HOME/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --global user.name t; git config --global user.email t@example.invalid
git config --global init.defaultBranch main
unset GIT_DIR GIT_WORK_TREE
pass=0; fail=0
ok()  { pass=$((pass + 1)); echo "ok   - $1"; }
bad() { fail=$((fail + 1)); echo "FAIL - $1${2:+ ($2)}"; }
# run MODE COMMAND: the hook in $repo; the command goes through stdin, it can be large.
run() { out="$(cd "$repo" && bash "$hook" "$1" < <(printf '%s' "$2" | jq -Rs '{tool_input:{command:.}}') 2>/dev/null)"; }
says() { run post "$2"; case "$out" in *"Reminder: $3 in "*) ok "$1" ;; *) bad "$1" "got '${out:0:200}'" ;; esac; }
silent() { run post "$2"; [ -z "$out" ] && ok "$1" || bad "$1" "got '${out:0:200}'"; }

git init -q --bare "$tmp/origin.git"; git init -q "$tmp/repo"; repo="$tmp/repo"
git -C "$repo" remote add origin "$tmp/origin.git"
echo a > "$repo/a.sh"; git -C "$repo" add -A; git -C "$repo" commit -qm one; git -C "$repo" push -q -u origin main
git -C "$repo" checkout -q -b dev; git -C "$repo" push -q -u origin dev
echo b > "$repo/b.sh"; git -C "$repo" add -A; git -C "$repo" commit -qm two

# The rest of a long command is still being written when the match is found on line 1:
# larger than a pipe's buffer, so a reader that closes early always breaks the writer.
long=$'\n'"$(head -c 400000 /dev/zero | tr '\0' y)"

says "commit: reminder" 'git commit -m two' committed
says "long commit command: reminder" "git commit -m two$long" committed
run pre 'git push'; git -C "$repo" push -q; says "push: reminder" 'git push' pushed
echo c > "$repo/c.sh"; git -C "$repo" add -A; git -C "$repo" commit -qm three
run pre "git push$long"; git -C "$repo" push -q; says "long push command: reminder" "git push$long" pushed
says "pr create: reminder against --base" 'gh pr create --base main' "opened a PR"
says "long pr create command: reminder against --base" "gh pr create --base main$long" "opened a PR"
git -C "$repo" update-ref refs/remotes/origin/tip HEAD
silent "long pr create: the first --base wins (no diff against it)" "gh pr create --base tip$long"$'\n--base main'
silent "no git command: silent" "ls$long"
echo d > "$repo/d.md"; git -C "$repo" add -A; git -C "$repo" commit -qm docs
silent "docs-only commit: silent" "git commit -m docs$long"

echo
echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
