#!/usr/bin/env bash
# CLI tests for bin/wt-reap (report first; --apply removes only when every safeguard holds, never forces).
# The seam is the command line: arguments, exit code, stdout, and what is left on disk afterwards
# (the worktree directory, the branch). Fixtures are real temporary git repositories made by this
# suite: a bare "remote", a main clone and linked worktrees. A fake `gh` first in the tool's gh search
# path (WT_REAP_TEST=1 + WT_REAP_GH_PATH) replays canned JSON per branch and records every argv. HOME and
# TMPDIR are throwaway. Shims first on PATH while the tool runs: a recording `git`, a recording `rm`, and a
# `timeout` that logs every gh the tool starts and blocks any gh but the fake (the tripwire against a real gh).
# Hermetic start: nothing inherited from the caller can change what the suite does, except the one
# documented override WT_REAP_SCRIPT (the script under test, for mutation proofs on a scratch copy).
# Usage: local-hooks/tests/run-wt-reap-tests.sh
set -uo pipefail
for _v in $(compgen -v); do case "$_v" in GH_*|GIT_*) unset "$_v" ;; esac; done
unset _v WT_REAP_TEST WT_REAP_GH_PATH BASH_ENV ENV GITHUB_TOKEN GITHUB_ENTERPRISE_TOKEN SHIM_BLOCK
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="$(cd "$here/../.." && pwd)/bin/wt-reap"
if [ -n "${WT_REAP_SCRIPT:-}" ]; then
  if [ ! -f "$WT_REAP_SCRIPT" ] || [ ! -x "$WT_REAP_SCRIPT" ]; then
    echo "run-wt-reap-tests: WT_REAP_SCRIPT=$WT_REAP_SCRIPT is not an executable file; refusing to fall back" >&2; exit 2
  fi
  script="$(cd "$(dirname "$WT_REAP_SCRIPT")" && pwd)/$(basename "$WT_REAP_SCRIPT")"
fi
echo "wt-reap suite: script under test = $script"
tmp="$(mktemp -d)"; trap 'chmod -R u+rwX "$tmp" 2>/dev/null; rm -rf "$tmp"' EXIT
export HOME="$tmp/home" TMPDIR="$tmp/tmp" GIT_CONFIG_NOSYSTEM=1
mkdir -p "$HOME" "$TMPDIR"
git config --global user.name "Test User"; git config --global user.email "test@example.invalid"
git config --global init.defaultBranch main; git config --global commit.gpgsign false
git config --global core.excludesFile /dev/null; git config --global protocol.file.allow always
export XDG_CONFIG_HOME="$HOME/.config"
fx="$tmp/fx"; REPO="$fx/repo"; REMOTE="$fx/remote.git"; WTS="$fx/wts"
ghd="$tmp/ghfx"; GH_LOG="$ghd/calls.log"
REC_GIT_LOG="$tmp/git.log"; REC_RM_LOG="$tmp/rm.log"; GH_ALL="$tmp/gh-all.log"; SHIM_LOG="$tmp/timeout-shim.log"; US=$'\x1f'
cwd0="$tmp/cwd"; mkdir -p "$cwd0"

fakebin="$tmp/bin"; mkdir -p "$fakebin"
cat >"$fakebin/gh" <<GH
#!/usr/bin/env bash
d="$ghd"; all="$GH_ALL"
GH
cat >>"$fakebin/gh" <<'GH'
US=$'\x1f'; line=""; for a in "$@"; do line+="$a$US"; done; printf '%s\n' "$line" >>"$d/calls.log"; printf '%s\n' "$line" >>"$all"
if [ -e "$d/env-probe" ]; then env >"$d/env.log"; fi
[ -e "$d/fail" ] && { echo "fake gh: simulated failure" >&2; exit 1; }
[ -e "$d/garbage" ] && { echo "this is not json"; exit 0; }
head=""; prev=""; for a in "$@"; do [ "$prev" = "--head" ] && head="$a"; prev="$a"; done
key="$(printf %s "$head" | sha1sum | cut -c1-12)"
n=$(( $(cat "$d/cnt.$key" 2>/dev/null || echo 0) + 1 )); echo "$n" >"$d/cnt.$key"
[ -e "$d/hook.$key.$n" ] && bash "$d/hook.$key.$n"
[ -e "$d/failon.$key.$n" ] && { echo "fake gh: simulated failure on call $n" >&2; exit 1; }
f="$d/resp.$key.$n.json"; [ -e "$f" ] || f="$d/resp.$key.json"
[ -e "$f" ] || { echo "fake gh: no fixture for $head" >&2; exit 1; }
cat "$f"
GH
chmod +x "$fakebin/gh"
shim="$tmp/shim"; mkdir -p "$shim"
for tool in git rm; do
  logv=REC_GIT_LOG; [ "$tool" = rm ] && logv=REC_RM_LOG
  cat >"$shim/$tool" <<SH
#!/usr/bin/env bash
log="\${$logv:-/dev/null}"
SH
  cat >>"$shim/$tool" <<SH
line=""; for a in "\$@"; do line+="\$a\$(printf '\\037')"; done; printf '%s\\n' "\$line" >>"\$log"
exec /usr/bin/$tool "\$@"
SH
  chmod +x "$shim/$tool"
done
cat >"$shim/timeout" <<SH
#!/usr/bin/env bash
log="$SHIM_LOG"; fakegh="$fakebin/gh"
SH
cat >>"$shim/timeout" <<'SH'
isgh=0; allow=1
for a in "$@"; do
  case "$a" in gh) isgh=1 ;; */gh) isgh=1; [ "$a" = "$fakegh" ] || allow=0 ;; esac
done
if [ "$isgh" = 1 ]; then
  if [ "$allow" = 1 ]; then echo "exec $*" >>"$log"; else echo "block $*" >>"$log"; exit 1; fi
fi
exec /usr/bin/timeout "$@"
SH
chmod +x "$shim/timeout"
: >"$REC_GIT_LOG"; : >"$REC_RM_LOG"; : >"$SHIM_LOG"; : >"$GH_ALL"
export REC_GIT_LOG REC_RM_LOG

pass=0; fail=0
ok()  { pass=$((pass + 1)); echo "ok   - $1"; }
bad() { fail=$((fail + 1)); echo "FAIL - $1"; [ -n "${2:-}" ] && echo "       $2"; }
t() { local n="$1"; shift; if "$@"; then ok "$n"; else bad "$n"; fi; }
no() { ! "$@"; }
has() { grep -Fxq -- "$1" <<<"$out"; }
hasre() { grep -Eq -- "$1" <<<"$out"; }
branch_exists() { git -C "$REPO" show-ref --verify -q "refs/heads/$1"; }
keyof() { printf %s "$1" | sha1sum | cut -c1-12; }

# wr ARGS...: run the tool (cwd = $WR_CWD) with the shims, the fake gh and the test seam on
WR_CWD="$cwd0"
wr() { out="$(cd "$WR_CWD" && env PATH="$shim:$PATH" WT_REAP_TEST=1 WT_REAP_GH_PATH="$fakebin" bash "$script" "$@" 2>"$tmp/err")"; rc=$?; err="$(cat "$tmp/err")"; }
# fixtures --------------------------------------------------------------------------------------
G() { git -C "$REPO" "$@"; }
newfx() {
  chmod -R u+rwX "$fx" 2>/dev/null; rm -rf "$fx" "$ghd"; mkdir -p "$fx" "$ghd" "$WTS"
  git init -q --bare "$REMOTE"; git clone -q "$REMOTE" "$REPO" 2>/dev/null
  echo base >"$REPO/README"; G add README; G commit -q -m base; G push -q -u origin main
  G remote set-head origin main
  printf '%s\n' '*.log' '*.pyc' 'node_modules/' '.env*' 'scratch-repo/' 'dist/' 'build/' 'venv/' '.venv/' '__pycache__/' '*.tmp' >>"$REPO/.git/info/exclude"
  : >"$GH_LOG"
}
# mkwt NAME BRANCH [nopush]: a linked worktree on BRANCH with one commit, pushed with upstream.
# The branch is made with update-ref + symbolic-ref so names git's own porcelain refuses (a leading
# dash) can still exist, which is the point.
mkwt() {
  local p="$WTS/$1" b="$2"
  G worktree add -q --detach "$p" main
  git -C "$p" update-ref "refs/heads/$b" HEAD; git -C "$p" symbolic-ref HEAD "refs/heads/$b"
  echo "$1" >"$p/$1.txt"; git -C "$p" add -- "$1.txt"; git -C "$p" commit -q -m "$1"
  [ "${3:-}" = nopush ] || git -C "$p" push -q -u origin "refs/heads/$b:refs/heads/$b"
}
tip() { G rev-parse "refs/heads/$1"; }
# ghsetb NAME NUMBER BASE [SHA]: one merged pull request whose base branch is BASE; ghset uses the default branch
ghsetb() { printf '[{"number":%s,"headRefOid":"%s","baseRefName":"%s"}]\n' "$2" "${4:-$(tip "$1")}" "$3" >"$ghd/resp.$(keyof "$1").json"; }
ghset() { ghsetb "$1" "$2" main "${3:-}"; }
ghnone() { echo '[]' >"$ghd/resp.$(keyof "$1").json"; }
snap() {
  { G worktree list --porcelain; G for-each-ref; G stash list
    (cd "$fx" && find . -path ./remote.git -prune -o ! -path '*/.git/*' -print0 | sort -z | xargs -0 -r sha256sum 2>&1)
    find "$REPO/.git/worktrees" "$REPO/.git/index" -type f -print0 2>/dev/null | sort -z | xargs -0 -r sha256sum
    find "$REPO/.git/worktrees" -type d | sort; } 2>&1
}
isroot() { [ "$(id -u)" = 0 ]; }

# 1. the big fixture: one worktree per case --------------------------------------------------------
BQ=$'q\'x"$(echo>MARK1);`echo>MARK2`'
build_big() {
  newfx
  mkwt ok feat-ok; ghset feat-ok 11
  mkwt meta feat-meta; echo '{}' >"$WTS/meta/.worktree-meta"; : >"$WTS/meta/a.pyc"; : >"$WTS/meta/b.pyc"; ghset feat-meta 12
  mkwt dirty feat-dirty; echo more >>"$WTS/dirty/dirty.txt"; ghset feat-dirty 13
  mkwt untr feat-untr; echo u >"$WTS/untr/u.txt"; ghset feat-untr 14
  mkwt staged feat-staged; echo s >"$WTS/staged/s.txt"; git -C "$WTS/staged" add s.txt; ghset feat-staged 15
  mkwt unp feat-unp; echo x >>"$WTS/unp/unp.txt"; git -C "$WTS/unp" commit -q -am more; ghset feat-unp 16
  mkwt noup feat-noup nopush; ghset feat-noup 17
  mkwt reused feat-reused; ghset feat-reused 18 1234567890123456789012345678901234567890
  mkwt open feat-open; ghnone feat-open
  mkwt feature-main feature-main; ghset feature-main 19
  G worktree add -q --detach "$WTS/detached" main
  G switch -q -c work
  G worktree add -q "$WTS/dflt" main; ghset main 20
  mkwt lock feat-lock; ghset feat-lock 21; G worktree lock "$WTS/lock"
  mkwt rb feat-rb; ghset feat-rb 22; mkdir "$(git -C "$WTS/rb" rev-parse --absolute-git-dir)/rebase-merge"
  mkwt mrg feat-mrg; ghset feat-mrg 23; : >"$(git -C "$WTS/mrg" rev-parse --absolute-git-dir)/MERGE_HEAD"
  mkwt stash feat-stash; echo z >>"$WTS/stash/stash.txt"; git -C "$WTS/stash" stash push -q; ghset feat-stash 24
  mkwt stash2 feat-stash2; ghset feat-stash2 25
  mkwt cwd feat-cwd; ghset feat-cwd 26
  mkwt cwd2 feat-cwd2; mkdir "$WTS/cwd2/sub"; echo s >"$WTS/cwd2/sub/f"; git -C "$WTS/cwd2" add sub/f; git -C "$WTS/cwd2" commit -q -m sub
  git -C "$WTS/cwd2" push -q; ghset feat-cwd2 27
  mkwt two feat-two
  printf '[{"headRefOid":"%s","number":30,"baseRefName":"main"},{"number":31,"headRefOid":"%s","baseRefName":"main"}]\n' 9999999999999999999999999999999999999999 "$(tip feat-two)" >"$ghd/resp.$(keyof feat-two).json"
  mkwt q "$BQ"; ghset "$BQ" 32
  mkwt dash --force; ghset --force 33
  mkwt dashdirty --delete; echo d >"$WTS/dashdirty/d.txt"; ghset --delete 34
}
line_removable() { echo "REMOVABLE $WTS/$1 $2 pr=$3"; }
line_keep() { echo "KEEP $WTS/$1 $2 $3"; }

build_big
before="$(snap)"
WR_CWD="$WTS/cwd"; wr --repo "$REPO"
rep_out="$out"; rep_rc=$rc
t "report: exit 0" test "$rep_rc" -eq 0
t "report: merged, clean, pushed, heads match is REMOVABLE" has "$(line_removable ok feat-ok 11)"
t "report: only .worktree-meta untracked is REMOVABLE, ignored files counted" has "$(line_removable meta feat-meta 12) ignored=2"
t "report: no ignored= suffix when nothing is ignored" no hasre 'feat-ok pr=11 ignored'
t "report: uncommitted change is KEEP" has "$(line_keep dirty feat-dirty 'uncommitted changes')"
t "report: untracked file is KEEP" has "$(line_keep untr feat-untr 'untracked files')"
t "report: staged change is KEEP" has "$(line_keep staged feat-staged 'uncommitted changes')"
t "report: unpushed commit is KEEP" has "$(line_keep unp feat-unp 'unpushed: local tip differs from upstream')"
t "report: no upstream is KEEP" has "$(line_keep noup feat-noup 'no upstream')"
t "report: reused branch name (merged PR head differs) is KEEP" has "$(line_keep reused feat-reused 'merged pull request head differs from branch tip')"
t "report: no merged pull request is KEEP" has "$(line_keep open feat-open 'no merged pull request')"
t "report: path ending in -main is KEEP" has "$(line_keep feature-main feature-main 'path ends in -main')"
t "report: the main working tree is KEEP" has "KEEP $REPO work main working tree"
t "report: detached HEAD is KEEP" has "$(line_keep detached '(detached)' 'detached HEAD')"
t "report: default branch is KEEP" has "$(line_keep dflt main 'default branch')"
t "report: locked is KEEP" has "$(line_keep lock feat-lock 'locked')"
t "report: rebase in progress is KEEP" has "$(line_keep rb feat-rb 'rebase in progress')"
t "report: merge in progress is KEEP" has "$(line_keep mrg feat-mrg 'merge in progress')"
t "report: a stash entry on the branch is KEEP" has "$(line_keep stash feat-stash 'stash entry references the branch')"
t "report: a stash on a branch whose name is a prefix does not block the longer name" has "$(line_removable stash2 feat-stash2 25)"
t "report: the worktree containing the current directory is KEEP" has "$(line_keep cwd feat-cwd 'current directory is inside it')"
t "report: a second merged PR with the matching head is found (any key order)" has "$(line_removable two feat-two 31)"
t "report: branch with quote, dollar, backtick and semicolon is REMOVABLE" has "$(line_removable q "$BQ" 32)"
t "report: branch named like an option (--force) is REMOVABLE" has "$(line_removable dash --force 33)"
t "report: a dirty branch named like an option (--delete) is KEEP" has "$(line_keep dashdirty --delete 'untracked files')"
t "report: prints the exact removal command" has "would run: git -C $REPO worktree remove -- $WTS/ok && git -C $REPO branch -d -- feat-ok"
t "report: the would-run command for a .worktree-meta worktree is plain (no temporary path)" has "would run: git -C $REPO worktree remove -- $WTS/meta && git -C $REPO branch -d -- feat-meta"
t "report: ...with one note saying .worktree-meta is treated as ignored for the removal" has "note: $WTS/meta: .worktree-meta is treated as ignored for this removal"
t "report: no temporary path or excludesFile appears in the report" no hasre 'core.excludesFile|exclude-worktree-meta'
t "report: gh was asked with --limit 100" grep -qF -- "--limit${US}100" "$GH_LOG"
t "report: summary line counts" has "wt-reap: 7 removable, 17 keep (report only; nothing changed)"
t "report: the quote branch never ran as code (no marker files)" test ! -e "$WR_CWD/MARK1" -a ! -e "$WR_CWD/MARK2" -a ! -e "$REPO/MARK1"
t "report mode changes nothing (worktrees, refs, stashes, file trees, indexes identical)" test "$before" = "$(snap)"

# the printed command is a faithful, runnable quoting (run it for the nastiest branch)
cmd_q="$(grep -F "branch -d -- " <<<"$rep_out" | grep -F 'MARK1' | sed 's/^would run: //')"
t "report: the printed command for the quoted branch runs as printed" bash -c 'test -n "$1" && eval "$1"' _ "$cmd_q"
t "report: ...and removed that worktree and branch" no test -d "$WTS/q"
t "report: ...and the branch is gone" no branch_exists "$BQ"
rm -f "$WR_CWD/MARK1" "$WR_CWD/MARK2"

# cwd inside a subdirectory of another worktree; the first one is then free
build_big; WR_CWD="$WTS/cwd2/sub"; wr
t "cwd in a subdirectory, no --repo: that worktree is KEEP" has "$(line_keep cwd2 feat-cwd2 'current directory is inside it')"
t "cwd in a subdirectory: another worktree is REMOVABLE" has "$(line_removable cwd feat-cwd 26)"
WR_CWD="$REPO"; wr
t "default repo is the one containing the current directory (main working tree)" has "$(line_removable ok feat-ok 11)"
WR_CWD="$cwd0"

# 2. --apply on the same kind of fixture -------------------------------------------------------------
build_big
WR_CWD="$WTS/cwd"; wr --repo "$REPO" --apply
t "apply: exit 0" test "$rc" -eq 0
t "apply: prints the removed worktrees with ignored counts" has "removed $WTS/ok feat-ok (ignored entries: 0, of which not dependency caches: 0)"
t "apply: summary" has "wt-reap: removed 7, failed 0, skipped 0, kept 17"
for c in "ok feat-ok" "meta feat-meta" "stash2 feat-stash2" "two feat-two" "q $BQ" "dash --force" "cwd2 feat-cwd2"; do
  n="${c%% *}"; b="${c#* }"
  t "apply: $n directory removed" no test -d "$WTS/$n"
  t "apply: $n branch removed" no branch_exists "$b"
done
for c in "dirty feat-dirty" "untr feat-untr" "staged feat-staged" "unp feat-unp" "noup feat-noup" "reused feat-reused" "open feat-open" \
         "feature-main feature-main" "detached" "dflt main" "lock feat-lock" "rb feat-rb" "mrg feat-mrg" "stash feat-stash" "cwd feat-cwd" "dashdirty --delete"; do
  n="${c%% *}"; b="${c#* }"
  t "apply: $n directory kept" test -d "$WTS/$n"
  [ "$c" = detached ] || t "apply: $n branch kept" branch_exists "$b"
done
t "apply: the main working tree is intact" test -f "$REPO/README"
t "apply: the dirty file is intact" grep -q more "$WTS/dirty/dirty.txt"
t "apply: the untracked file is intact" test -f "$WTS/untr/u.txt"
t "apply: the stash is intact" test "$(G stash list | wc -l)" -eq 1
t "apply: the quote branch never ran as code" test ! -e "$WR_CWD/MARK1" -a ! -e "$WR_CWD/MARK2" -a ! -e "$REPO/MARK1"
WR_CWD="$cwd0"

# 3. the re-check before acting (the fake gh changes the world between the report and the removal)
newfx
mkwt rc1 feat-rc1; ghset feat-rc1 41
printf 'echo late >"%s/rc1/late.txt"\n' "$WTS" >"$ghd/hook.$(keyof feat-rc1).1"
mkwt rc2 feat-rc2; ghset feat-rc2 42; echo '[]' >"$ghd/resp.$(keyof feat-rc2).2.json"
mkwt rc3 feat-rc3; ghset feat-rc3 43
wr --repo "$REPO" --apply
t "re-check: judged REMOVABLE first" has "$(line_removable rc1 feat-rc1 41)"
t "re-check: a file that appeared after the report is SKIPPED, not removed" hasre "^SKIPPED $WTS/rc1 feat-rc1: changed since the report: untracked files"
t "re-check: its directory and branch remain" test -d "$WTS/rc1" -a -f "$WTS/rc1/late.txt"
t "re-check: ...branch remains" branch_exists feat-rc1
t "re-check: a PR state that changed to none is SKIPPED" hasre "^SKIPPED $WTS/rc2 feat-rc2: changed since the report: no merged pull request"
t "re-check: ...its directory and branch remain" test -d "$WTS/rc2"
t "re-check: ...branch remains" branch_exists feat-rc2
t "re-check: an unchanged one is still removed" hasre "^removed $WTS/rc3 feat-rc3 "
t "re-check: skipped is not a failure (exit 0)" test "$rc" -eq 0
t "re-check: gh was asked twice for a removed worktree" test "$(grep -c -F "feat-rc3" "$GH_LOG")" -eq 2

# 4. gh unavailable: exit 10, nothing removed, in either mode
newfx; mkwt g1 feat-g1; ghset feat-g1 51
touch "$ghd/fail"
for mode in "" "--apply"; do
  wr --repo "$REPO" $mode
  t "gh error ${mode:-report}: exit 10" test "$rc" -eq 10
  t "gh error ${mode:-report}: message" test "$err" = "wt-reap: gh unavailable"
  t "gh error ${mode:-report}: nothing on stdout" test -z "$out"
  t "gh error ${mode:-report}: directory and branch remain" test -d "$WTS/g1"
  t "gh error ${mode:-report}: ...branch remains" branch_exists feat-g1
done
rm -f "$ghd/fail"; touch "$ghd/garbage"
wr --repo "$REPO" --apply
t "gh answering with non-JSON: exit 10 and nothing removed" test "$rc" -eq 10 -a -d "$WTS/g1"
rm -f "$ghd/garbage"
mkdir -p "$tmp/nogh"
for mode in "" "--apply"; do
  out="$(cd "$cwd0" && env PATH="$shim:$PATH" WT_REAP_TEST=1 WT_REAP_GH_PATH="$tmp/nogh" bash "$script" --repo "$REPO" $mode 2>"$tmp/err")"; rc=$?; err="$(cat "$tmp/err")"
  t "gh missing ${mode:-report}: exit 10, message, nothing removed" test "$rc" -eq 10 -a "$err" = "wt-reap: gh unavailable" -a -d "$WTS/g1"
done
: >"$SHIM_LOG"; n0="$(wc -l <"$GH_LOG")"
out="$(cd "$cwd0" && env PATH="$shim:$PATH" WT_REAP_GH_PATH="$fakebin" bash "$script" --repo "$REPO" --apply 2>"$tmp/err")"; rc=$?
t "the gh path seam is refused without WT_REAP_TEST (the fake is not used, nothing removed)" test "$rc" -eq 2 -a -d "$WTS/g1" -a "$(wc -l <"$GH_LOG")" -eq "$n0"
t "...and the refused run started no gh, neither the system one" test ! -s "$SHIM_LOG"
: >"$SHIM_LOG"
out="$(cd "$cwd0" && env PATH="$shim:$PATH" bash "$script" --repo "$REPO" --apply 2>"$tmp/err")"; rc=$?
t "a real run asks the system gh, which the tripwire blocks: nothing removed" test "$rc" -eq 10 -a -d "$WTS/g1"
t "...and the system gh was blocked by the tripwire, not run" grep -q '^block' "$SHIM_LOG"
: >"$SHIM_LOG"
touch "$ghd/env-probe"; export FOO_SECRET=leak; wr --repo "$REPO" --apply; unset FOO_SECRET
t "gh runs under a pinned environment (fixed PATH, no inherited variables)" bash -c '! grep -q FOO_SECRET "$1" && grep -qx "PATH=/usr/local/bin:/usr/bin:/bin" "$1"' _ "$ghd/env.log"
rm -f "$ghd/env-probe"

# 5. recovery: one removal fails, the others proceed
newfx
mkwt a1 feat-a1; ghset feat-a1 61
mkwt rf feat-rf; mkdir "$WTS/rf/sub"; echo f >"$WTS/rf/sub/f"; git -C "$WTS/rf" add sub/f; git -C "$WTS/rf" commit -q -m sub; git -C "$WTS/rf" push -q; ghset feat-rf 62
chmod 555 "$WTS/rf/sub"
mkwt z1 feat-z1; ghset feat-z1 63
if isroot; then echo "SKIP - removal failure: root ignores directory permissions"; else
  wr --repo "$REPO" --apply
  t "recovery: exit 1" test "$rc" -eq 1
  t "recovery: the failure is reported with git's error" hasre "^FAILED $WTS/rf feat-rf: git worktree remove failed: "
  t "recovery: the failed one is kept (directory)" test -d "$WTS/rf"
  t "recovery: ...and its branch" branch_exists feat-rf
  t "recovery: the one before it was removed" no test -d "$WTS/a1"
  t "recovery: the one after it was removed (and its branch)" no branch_exists feat-z1
  t "recovery: summary" has "wt-reap: removed 2, failed 1, skipped 0, kept 1"
  chmod 755 "$WTS/rf/sub"
fi

# 6. option handling, --json, a different repository
newfx; mkwt j1 feat-j1; ghset feat-j1 71; mkwt j2 feat-j2; echo m >>"$WTS/j2/j2.txt"; ghset feat-j2 72
wr --bogus; t "usage: unknown option exits 2" test "$rc" -eq 2
t "usage: names --include-ignored" grep -q -- "--include-ignored" <<<"$err"
wr --repo; t "usage: --repo without a value exits 2" test "$rc" -eq 2
wr --repo "$tmp/cwd"; t "usage: not a repository exits 2" test "$rc" -eq 2
wr --repo "$REPO" --json
t "json: one array, valid" bash -c 'jq -e "type == \"array\"" >/dev/null <<<"$1"' _ "$out"
t "json: REMOVABLE entry carries path, branch, pr and command" bash -c 'jq -e --arg p "$2/j1" ".[] | select(.path == \$p and .verdict == \"REMOVABLE\" and .branch == \"feat-j1\" and .pr == 71 and (.command | test(\"worktree remove\")))" >/dev/null <<<"$1"' _ "$out" "$WTS"
t "json: KEEP entry carries its reason" bash -c 'jq -e --arg p "$2/j2" ".[] | select(.path == \$p and .verdict == \"KEEP\" and .reason == \"uncommitted changes\")" >/dev/null <<<"$1"' _ "$out" "$WTS"
t "json: json mode changes nothing" test -d "$WTS/j1"
mkdir -p "$fx/other"; git init -q "$fx/other/r"; git -C "$fx/other/r" commit -q --allow-empty -m o
git -C "$fx/other/r" worktree add -q -b feat-other "$fx/other/wt"; ghset feat-other 99 "$(git -C "$fx/other/r" rev-parse feat-other)"
ob="$(git -C "$fx/other/r" worktree list --porcelain)"
wr --repo "$REPO" --apply --json
t "json --apply: result recorded per worktree (removed, and null for a kept one)" bash -c 'jq -e "(.[] | select(.branch == \"feat-j1\") | .result == \"removed\") and (.[] | select(.branch == \"feat-j2\") | .result == null)" >/dev/null <<<"$1"' _ "$out"
t "json --apply: nothing but JSON on stdout" bash -c 'jq -e . >/dev/null <<<"$1"' _ "$out"
t "another repository: its worktrees are untouched and gh never asked about them" test "$ob" = "$(git -C "$fx/other/r" worktree list --porcelain)" -a -d "$fx/other/wt" -a "$(grep -c feat-other "$GH_LOG")" -eq 0
t "git refuses a space in a branch name, so none can reach the tool" no git check-ref-format --branch 'a b'

# 8. ignored files (git worktree remove deletes them with the worktree) ----------------------------------
lnum() { grep -nFx -- "$1" <<<"$out" | head -1 | cut -d: -f1; }
build_ign() {
  newfx; rm -f "$XDG_CONFIG_HOME/wt-reap/ignorable"
  mkwt nm feat-nm; mkdir "$WTS/nm/node_modules"; : >"$WTS/nm/node_modules/p.js"; ghset feat-nm 81
  mkwt env feat-env; echo S=1 >"$WTS/env/.env"; ghset feat-env 82
  mkwt nest feat-nest; mkdir "$WTS/nest/scratch-repo"; git init -q "$WTS/nest/scratch-repo"; : >"$WTS/nest/scratch-repo/f"; ghset feat-nest 83
  mkwt gen feat-gen; echo g >"$WTS/gen/gen.tmp"; ghset feat-gen 84
}
SECRET_REASON='ignored files present (secret-looking, never removed): .env'
NM_RM="removing $WTS/nm (ignored entries: 1, of which not dependency caches: 0)"
build_ign; wr --repo "$REPO"
t "ignored: only node_modules/ ignored is REMOVABLE" has "$(line_removable nm feat-nm 81) ignored=1"
t "ignored: an ignored .env is KEEP and the reason names it" has "$(line_keep env feat-env "$SECRET_REASON")"
t "ignored: a non-dependency ignored file is KEEP, reason 'ignored files present'" has "$(line_keep gen feat-gen 'ignored files present (1): gen.tmp')"
t "ignored: a nested repository in an ignored path is KEEP" has "$(line_keep nest feat-nest 'nested repository in ignored path')"
wr --repo "$REPO" --json
t "ignored: json carries ignored and ignored_outside" bash -c 'jq -e ".[] | select(.branch == \"feat-env\") | (.ignored == 1 and .ignored_outside == 1)" >/dev/null <<<"$1"' _ "$out"
wr --repo "$REPO" --apply
t "ignored apply: node_modules worktree removed, announced first" test "$(lnum "$NM_RM")" -gt 0 -a "$(lnum "$NM_RM")" -lt "$(lnum "removed $WTS/nm feat-nm (ignored entries: 1, of which not dependency caches: 0)")"
t "ignored apply: node_modules worktree and branch gone" bash -c '[ ! -d "$1" ]' _ "$WTS/nm"
t "ignored apply: the .env worktree is kept with its file" test -f "$WTS/env/.env"
t "ignored apply: the gen.tmp worktree is kept with its file" test -f "$WTS/gen/gen.tmp"
t "ignored apply: ...and its branch" branch_exists feat-env
t "ignored apply: the nested repository survives" test -d "$WTS/nest/scratch-repo/.git"
build_ign; wr --repo "$REPO" --apply --include-ignored
t "include-ignored: gen.tmp worktree is REMOVABLE" has "$(line_removable gen feat-gen 84) ignored=1"
t "include-ignored: the report lists the ignored file before removal" has "  will delete ignored files (1): gen.tmp"
t "include-ignored: a secret-looking .env is still KEEP and named" has "$(line_keep env feat-env "$SECRET_REASON")"
E_RM="removing $WTS/gen (ignored entries: 1, of which not dependency caches: 1)"
t "include-ignored: the removing line (with counts) comes before the removed line" test "$(lnum "$E_RM")" -gt 0 -a "$(lnum "$E_RM")" -lt "$(lnum "removed $WTS/gen feat-gen (ignored entries: 1, of which not dependency caches: 1)")"
t "include-ignored: the gen.tmp worktree is removed" bash -c '[ ! -d "$1" ]' _ "$WTS/gen"
t "include-ignored: the .env worktree and its file survive" test -f "$WTS/env/.env"
t "include-ignored: a nested repository is still KEEP" has "$(line_keep nest feat-nest 'nested repository in ignored path')"
t "include-ignored: ...and survives" test -d "$WTS/nest/scratch-repo/.git"
build_ign; mkdir -p "$XDG_CONFIG_HOME/wt-reap"; printf '# comment\n\n.env*\n*.tmp\n' >"$XDG_CONFIG_HOME/wt-reap/ignorable"
wr --repo "$REPO"
t "owner file: *.tmp listed makes the gen.tmp worktree REMOVABLE" has "$(line_removable gen feat-gen 84) ignored=1"
t "owner file: .env* listed does not make a secret removable (still KEEP)" has "$(line_keep env feat-env "$SECRET_REASON")"
t "owner file: nested repository is still KEEP" has "$(line_keep nest feat-nest 'nested repository in ignored path')"
build_ign; mkdir -p "$XDG_CONFIG_HOME/wt-reap"; printf '$(touch MARKER)\n`touch MARKER`\n' >"$XDG_CONFIG_HOME/wt-reap/ignorable"
wr --repo "$REPO"
t "owner file: command text is only a glob (.env still KEEP)" has "$(line_keep env feat-env "$SECRET_REASON")"
t "owner file: command text is only a glob (gen.tmp still KEEP)" has "$(line_keep gen feat-gen 'ignored files present (1): gen.tmp')"
t "owner file: nothing executed (no marker file)" test ! -e "$cwd0/MARKER" -a ! -e "$REPO/MARKER" -a ! -e "$WTS/env/MARKER"
rm -f "$XDG_CONFIG_HOME/wt-reap/ignorable"

# 8b. ignored build outputs are inspected; dependency caches are not; secrets are never removed ---------------
build_ign2() {
  newfx; rm -f "$XDG_CONFIG_HOME/wt-reap/ignorable"
  mkwt dn feat-dn; mkdir "$WTS/dn/dist"; echo 'notes' >"$WTS/dn/dist/NOTES.txt"; ghset feat-dn 91
  mkwt dne feat-dne; mkdir "$WTS/dne/dist"; echo 'TOKEN=abc' >"$WTS/dne/dist/NOTES.env"; ghset feat-dne 98
  mkwt bo feat-bo; mkdir "$WTS/bo/build"; echo bin >"$WTS/bo/build/output.bin"; ghset feat-bo 92
  mkwt dep feat-dep; mkdir -p "$WTS/dep/node_modules/x" "$WTS/dep/.venv/lib" "$WTS/dep/__pycache__"; echo 'home = /usr' >"$WTS/dep/.venv/pyvenv.cfg"
  echo js >"$WTS/dep/node_modules/x/i.js"; echo py >"$WTS/dep/.venv/lib/a.py"; : >"$WTS/dep/__pycache__/m.pyc"; ghset feat-dep 93
  mkwt el feat-el; echo S=1 >"$WTS/el/.env.local"; ghset feat-el 94
  mkwt pk feat-pk; mkdir "$WTS/pk/dist"; echo k >"$WTS/pk/dist/server.key"; echo ok >"$WTS/pk/dist/a.js"; ghset feat-pk 95
}
build_ign2; b2="$(snap)"; wr --repo "$REPO"
t "build outputs: dist/NOTES.txt in a merged clean worktree is KEEP, 'ignored files present'" has "$(line_keep dn feat-dn 'ignored files present (1): dist/NOTES.txt')"
t "build outputs: dist/NOTES.env (matches *.env) is KEEP as secret-looking" has "$(line_keep dne feat-dne 'ignored files present (secret-looking, never removed): dist/NOTES.env')"
t "build outputs: build/output.bin alone is KEEP without --include-ignored" has "$(line_keep bo feat-bo 'ignored files present (1): build/output.bin')"
t "build outputs: node_modules, .venv and __pycache__ with files only is REMOVABLE" has "$(line_removable dep feat-dep 93) ignored=3"
t "build outputs: a secret-looking file in dist/ is KEEP and named (even though dist is a build output)" hasre "^KEEP $WTS/pk feat-pk ignored files present \(secret-looking, never removed\): dist/server.key"
t "build outputs: report mode removes nothing" test "$b2" = "$(snap)"
wr --repo "$REPO" --apply
t "build outputs apply: dist/NOTES.txt survives with its content" grep -q 'notes' "$WTS/dn/dist/NOTES.txt"
t "build outputs apply: dist/NOTES.env survives with its content" grep -q 'TOKEN=abc' "$WTS/dne/dist/NOTES.env"
t "build outputs apply: ...and its branch" branch_exists feat-dn
t "build outputs apply: build/output.bin survives" test -f "$WTS/bo/build/output.bin"
t "build outputs apply: the dependency-cache-only worktree and its branch are removed" bash -c '[ ! -d "$1" ]' _ "$WTS/dep"
t "build outputs apply: ...branch" no branch_exists feat-dep
t "build outputs apply: .env.local survives" test -f "$WTS/el/.env.local"
t "build outputs apply: dist/server.key survives" test -f "$WTS/pk/dist/server.key"
build_ign2; wr --repo "$REPO" --apply --include-ignored
t "build outputs include-ignored: build/output.bin worktree is REMOVABLE" has "$(line_removable bo feat-bo 92) ignored=1"
t "build outputs include-ignored: the report lists the count and the file before removal" has "  will delete ignored files (1): build/output.bin"
t "build outputs include-ignored: the listing comes before the removed line" test "$(lnum "  will delete ignored files (1): build/output.bin")" -gt 0 -a "$(lnum "  will delete ignored files (1): build/output.bin")" -lt "$(lnum "removed $WTS/bo feat-bo (ignored entries: 1, of which not dependency caches: 1)")"
t "build outputs include-ignored: build/output.bin worktree is removed" bash -c '[ ! -d "$1" ]' _ "$WTS/bo"
t "build outputs include-ignored: dist/NOTES.txt worktree is removed too" bash -c '[ ! -d "$1" ]' _ "$WTS/dn"
t "build outputs include-ignored: .env.local is KEEP and named" has "$(line_keep el feat-el 'ignored files present (secret-looking, never removed): .env.local')"
t "build outputs include-ignored: ...and survives" test -f "$WTS/el/.env.local"
t "build outputs include-ignored: dist/server.key is KEEP and survives" test -f "$WTS/pk/dist/server.key"
build_ign2; wr --repo "$REPO" --json --include-ignored
t "build outputs: json carries the ignored paths" bash -c 'jq -e ".[] | select(.branch == \"feat-bo\") | (.ignored_paths == [\"build/output.bin\"])" >/dev/null <<<"$1"' _ "$out"
build_ign2; mkdir "$WTS/dep/build"; mkdir -p "$WTS/dep/dist/node_modules/y"; : >"$WTS/dep/dist/node_modules/y/z.js"
wr --repo "$REPO"
t "build outputs: node_modules nested in dist/ is a dependency cache, not inspected" has "$(line_removable dep feat-dep 93) ignored=4"

# 8d. unreadable paths, secrets in caches, look-alike cache names, every secret pattern, links, the race ------------
build_r2() {
  newfx; rm -f "$XDG_CONFIG_HOME/wt-reap/ignorable"
  mkwt unr1 feat-unr1; mkdir -p "$WTS/unr1/node_modules/q" "$WTS/unr1/node_modules/ok"; : >"$WTS/unr1/node_modules/q/f"; ghset feat-unr1 201
  mkwt unr2 feat-unr2; mkdir -p "$WTS/unr2/build/sub"; : >"$WTS/unr2/build/sub/f"; ghset feat-unr2 202
  mkwt sec1 feat-sec1; mkdir -p "$WTS/sec1/node_modules/x"; echo S=1 >"$WTS/sec1/node_modules/x/.env"; ghset feat-sec1 203
  mkwt sec2 feat-sec2; mkdir -p "$WTS/sec2/.venv"; echo 'home = /usr' >"$WTS/sec2/.venv/pyvenv.cfg"; echo S=1 >"$WTS/sec2/.venv/.env"; ghset feat-sec2 204
  mkwt v1 feat-v1; mkdir "$WTS/v1/venv"; echo n >"$WTS/v1/venv/notes.txt"; ghset feat-v1 205
  mkwt v2 feat-v2; mkdir "$WTS/v2/venv"; echo 'home = /usr' >"$WTS/v2/venv/pyvenv.cfg"; echo n >"$WTS/v2/venv/lib.py"; ghset feat-v2 206
  mkwt v3 feat-v3; mkdir -p "$WTS/v3/build/sub/venv"; echo n >"$WTS/v3/build/sub/venv/notes.txt"; ghset feat-v3 207
  mkdir -p "$tmp/outside"; echo precious >"$tmp/outside/target.txt"
  mkwt lk feat-lk; mkdir "$WTS/lk/build"; ln -s "$tmp/outside/target.txt" "$WTS/lk/build/link"; ghset feat-lk 208
  if ! isroot; then chmod 000 "$WTS/unr1/node_modules/q" "$WTS/unr2/build/sub"; fi
}
if isroot; then echo "SKIP - unreadable directory cases: root ignores directory permissions"; fi
build_r2; wr --repo "$REPO"
if ! isroot; then
  t "unreadable: a directory inside node_modules is KEEP, not REMOVABLE" has "$(line_keep unr1 feat-unr1 'cannot read an ignored directory: node_modules/q')"
  t "unreadable: build/ holding only an unreadable subdirectory is KEEP, not REMOVABLE ignored=0" has "$(line_keep unr2 feat-unr2 'cannot read an ignored directory: build/sub')"
  wr --repo "$REPO" --apply --include-ignored
  t "unreadable apply: both worktrees remain" test -d "$WTS/unr1" -a -d "$WTS/unr2"
  chmod -R u+rwX "$WTS/unr1" "$WTS/unr2"; build_r2; wr --repo "$REPO"
fi
t "caches: a .env inside node_modules/x is KEEP and named" has "$(line_keep sec1 feat-sec1 'ignored files present (secret-looking, never removed): node_modules/x/.env')"
t "caches: a .env inside a real .venv is KEEP and named" has "$(line_keep sec2 feat-sec2 'ignored files present (secret-looking, never removed): .venv/.env')"
t "caches: a folder called venv without pyvenv.cfg is inspected (KEEP)" has "$(line_keep v1 feat-v1 'ignored files present (1): venv/notes.txt')"
t "caches: a venv with pyvenv.cfg is a cache (REMOVABLE)" has "$(line_removable v2 feat-v2 206) ignored=1"
t "caches: a look-alike venv nested in build/ is inspected (KEEP)" has "$(line_keep v3 feat-v3 'ignored files present (1): build/sub/venv/notes.txt')"
t "link: a symlink in an ignored dir counts as an ignored file (KEEP without the flag)" has "$(line_keep lk feat-lk 'ignored files present (1): build/link')"
wr --repo "$REPO" --apply --include-ignored
t "caches include-ignored: the .env in node_modules is still KEEP and survives" test -f "$WTS/sec1/node_modules/x/.env"
t "caches include-ignored: the .env in .venv is still KEEP and survives" test -f "$WTS/sec2/.venv/.env"
t "caches include-ignored: the look-alike venvs hold plain files, so the flag removes them (and only the flag)" bash -c '[ ! -d "$1/v1" ] && [ ! -d "$1/v3" ]' _ "$WTS"
t "caches include-ignored: the real venv worktree is removed" bash -c '[ ! -d "$1" ]' _ "$WTS/v2"
t "link include-ignored: the worktree with a symlink is removed" bash -c '[ ! -d "$1" ]' _ "$WTS/lk"
t "link include-ignored: the link target outside the worktree survives" grep -q precious "$tmp/outside/target.txt"

# every secret pattern, by name (case-insensitive) or by a parent directory, kept even with --include-ignored
newfx; rm -f "$XDG_CONFIG_HOME/wt-reap/ignorable"
npat=0; patnames=(.env .env.local prod.env PROD.ENV .envrc secrets.yml Secrets.json db-secret.json terraform.tfstate terraform.tfstate.backup .npmrc .pypirc .netrc .git-credentials server.pem a.key id_rsa a.p12 a.keystore credentials.json Credentials/a.json)
for n in "${patnames[@]}"; do
  npat=$((npat + 1)); mkwt "pat$npat" "feat-pat$npat"; mkdir -p "$WTS/pat$npat/build/$(dirname "$n")"; echo x >"$WTS/pat$npat/build/$n"; ghset "feat-pat$npat" $((300 + npat))
done
mkwt nearmiss feat-near; mkdir "$WTS/nearmiss/build"; echo x >"$WTS/nearmiss/build/my-secret.txt"; echo x >"$WTS/nearmiss/build/environment.txt"; ghset feat-near 399
wr --repo "$REPO" --include-ignored
npat=0
for n in "${patnames[@]}"; do
  npat=$((npat + 1))
  t "secret pattern: build/$n is KEEP even with --include-ignored" hasre "^KEEP $WTS/pat$npat feat-pat$npat ignored files present \(secret-looking, never removed\): "
done
t "secret pattern: a near miss (my-secret.txt, environment.txt) is not a secret, removable with the flag" has "$(line_removable nearmiss feat-near 399) ignored=1"
wr --repo "$REPO" --apply --include-ignored
t "secret pattern apply: every secret survives" bash -c 'n=0; for d in "$1"/pat*; do n=$((n+1)); done; [ "$n" -eq "$2" ]' _ "$WTS" "${#patnames[@]}"
t "secret pattern apply: the near-miss worktree is removed" bash -c '[ ! -d "$1" ]' _ "$WTS/nearmiss"

# a large node_modules is still quick: name-only scan, no file read
newfx; mkwt big feat-big; ghset feat-big 401
mkdir -p "$WTS/big/node_modules"
for d in $(seq 1 40); do mkdir "$WTS/big/node_modules/p$d"; (cd "$WTS/big/node_modules/p$d" && seq 1 100 | sed 's/^/f/' | xargs touch); done
nf="$(find "$WTS/big/node_modules" -type f | wc -l)"
t0=$(date +%s%N); wr --repo "$REPO"; t1=$(date +%s%N); ms=$(( (t1 - t0) / 1000000 ))
echo "info - report over a node_modules of $nf files took ${ms} ms"
t "large node_modules ($nf files): REMOVABLE" has "$(line_removable big feat-big 401) ignored=1"
t "large node_modules: the report took under 5 s (${ms} ms)" test "$ms" -lt 5000

# the race: files that appear after the ignored-file scan (during the gh lookup) must stop the removal
newfx
mkwt rc1 feat-race1; mkdir "$WTS/rc1/node_modules"; : >"$WTS/rc1/node_modules/p.js"; ghset feat-race1 411
printf 'mkdir -p "%s/rc1/dist"; echo late >"%s/rc1/dist/late.txt"\n' "$WTS" "$WTS" >"$ghd/hook.$(keyof feat-race1).2"
mkwt rc2 feat-race2; mkdir "$WTS/rc2/build"; echo a >"$WTS/rc2/build/a.bin"; ghset feat-race2 412
printf 'echo b >"%s/rc2/build/b.bin"\n' "$WTS" >"$ghd/hook.$(keyof feat-race2).2"
mkwt rc3 feat-race3; mkdir "$WTS/rc3/node_modules"; : >"$WTS/rc3/node_modules/p.js"; ghset feat-race3 413
printf 'echo S=1 >"%s/rc3/node_modules/.env"\n' "$WTS" >"$ghd/hook.$(keyof feat-race3).2"
mkwt rc4 feat-race4; mkdir "$WTS/rc4/node_modules"; : >"$WTS/rc4/node_modules/p.js"; ghset feat-race4 414
wr --repo "$REPO" --apply --include-ignored
t "race: an ignored file created after the scan is SKIPPED, not deleted" hasre "^SKIPPED $WTS/rc1 feat-race1: changed since the re-check: ignored files changed"
t "race: ...it survives" test -f "$WTS/rc1/dist/late.txt"
t "race: with --include-ignored, a changed set of ignored files is SKIPPED" hasre "^SKIPPED $WTS/rc2 feat-race2: changed since the re-check: ignored files changed"
t "race: ...both files survive" test -f "$WTS/rc2/build/a.bin" -a -f "$WTS/rc2/build/b.bin"
t "race: a secret created in a cache after the scan is SKIPPED" hasre "^SKIPPED $WTS/rc3 feat-race3: changed since the re-check: ignored files present \(secret-looking"
t "race: ...it survives" test -f "$WTS/rc3/node_modules/.env"
t "race: an untouched worktree is still removed" bash -c '[ ! -d "$1" ]' _ "$WTS/rc4"
t "race: skipped is not a failure (exit 0)" test "$rc" -eq 0

# the same race without the flag: the late file is reported as ignored files present
newfx; mkwt rc5 feat-race5; mkdir "$WTS/rc5/node_modules"; : >"$WTS/rc5/node_modules/p.js"; ghset feat-race5 415
printf 'mkdir -p "%s/rc5/dist"; echo late >"%s/rc5/dist/late.txt"\n' "$WTS" "$WTS" >"$ghd/hook.$(keyof feat-race5).2"
wr --repo "$REPO" --apply
t "race, no flag: a late ignored file is SKIPPED as ignored files present" hasre "^SKIPPED $WTS/rc5 feat-race5: changed since the re-check: ignored files present \(1\): dist/late.txt"
t "race, no flag: ...it survives" test -f "$WTS/rc5/dist/late.txt"

# 8c. a failing worktree listing during the re-check: nothing is removed, exit 10, the message says so
newfx; mkwt wl1 feat-wl1; ghset feat-wl1 96; mkwt wl2 feat-wl2; ghset feat-wl2 97
shimwl="$tmp/shimwl"; mkdir -p "$shimwl"; rm -f "$tmp/wl.count"
cat >"$shimwl/git" <<SH
#!/usr/bin/env bash
prev=""
for a in "\$@"; do
  if [ "\$prev" = worktree ] && [ "\$a" = list ]; then
    n=\$(( \$(cat "$tmp/wl.count" 2>/dev/null || echo 0) + 1 )); echo "\$n" >"$tmp/wl.count"
    [ "\$n" -gt 1 ] && { echo "fake git: worktree list failed" >&2; exit 1; }
  fi
  prev="\$a"
done
exec "$shim/git" "\$@"
SH
chmod +x "$shimwl/git"
out="$(cd "$cwd0" && env PATH="$shimwl:$shim:$PATH" WT_REAP_TEST=1 WT_REAP_GH_PATH="$fakebin" bash "$script" --repo "$REPO" --apply 2>"$tmp/err")"; rc=$?; err="$(cat "$tmp/err")"
t "listing fails in the re-check: both were judged REMOVABLE first" test "$(grep -c '^REMOVABLE' <<<"$out")" -eq 2
t "listing fails in the re-check: exit 10" test "$rc" -eq 10
t "listing fails in the re-check: the message says the listing failed" grep -q 'wt-reap: git worktree list failed' <<<"$err"
t "listing fails in the re-check: each is SKIPPED with the reason" hasre "^SKIPPED $WTS/wl1 feat-wl1: git worktree list failed during the re-check"
t "listing fails in the re-check: ...also the later one" hasre "^SKIPPED $WTS/wl2 feat-wl2: git worktree list failed during the re-check"
t "listing fails in the re-check: nothing removed (directories)" test -d "$WTS/wl1" -a -d "$WTS/wl2"
t "listing fails in the re-check: nothing removed (branches)" bash -c 'git -C "$1" show-ref --verify -q refs/heads/feat-wl1 && git -C "$1" show-ref --verify -q refs/heads/feat-wl2' _ "$REPO"
t "listing fails in the re-check: summary counts them as skipped" has "wt-reap: removed 0, failed 0, skipped 2, kept 1"

# 9. a later gh failure during the re-check: earlier removals are reported, the rest SKIPPED, exit 10
newfx
mkwt r1 feat-r1; ghset feat-r1 101
mkwt r2 feat-r2; ghset feat-r2 102; touch "$ghd/failon.$(keyof feat-r2).2"
mkwt r3 feat-r3; ghset feat-r3 103
wr --repo "$REPO" --apply
t "re-check gh failure: exit 10" test "$rc" -eq 10
t "re-check gh failure: stderr says gh unavailable" test "$err" = "wt-reap: gh unavailable"
t "re-check gh failure: the earlier removal is listed" hasre "^removed $WTS/r1 feat-r1 "
t "re-check gh failure: the earlier worktree is really gone" bash -c '[ ! -d "$1" ]' _ "$WTS/r1"
t "re-check gh failure: the failing one is SKIPPED with the reason" hasre "^SKIPPED $WTS/r2 feat-r2: gh unavailable during the re-check"
t "re-check gh failure: the remaining one is SKIPPED too" hasre "^SKIPPED $WTS/r3 feat-r3: gh unavailable during the re-check"
t "re-check gh failure: both are kept on disk" test -d "$WTS/r2" -a -d "$WTS/r3"
t "re-check gh failure: summary line is printed" hasre '^wt-reap: removed 1, failed 0, skipped 2, kept 1'

# 10. a dirty submodule must not be hidden by diff.ignoreSubmodules
newfx
git init -q "$fx/subrepo"; echo s >"$fx/subrepo/s"; git -C "$fx/subrepo" add s; git -C "$fx/subrepo" commit -q -m s
mkwt sm feat-sm; git -C "$WTS/sm" submodule -q add "$fx/subrepo" sub; git -C "$WTS/sm" commit -q -m sub; git -C "$WTS/sm" push -q
G config diff.ignoreSubmodules all; echo dirty >>"$WTS/sm/sub/s"; ghset feat-sm 111
t "submodule fixture: plain git status is blind to the dirty submodule" test -z "$(git -C "$WTS/sm" status --porcelain)"
wr --repo "$REPO"
t "submodule: a dirty submodule makes the worktree KEEP" has "$(line_keep sm feat-sm 'uncommitted changes')"

# 11. upstream gone after a merge
newfx
mkwt g1 feat-g1; ghset feat-g1 121
mkwt g2 feat-g2; ghset feat-g2 122 1234567890123456789012345678901234567890
mkwt g3 feat-g3; ghset feat-g3 123; echo more >>"$WTS/g3/g3.txt"; git -C "$WTS/g3" commit -q -am extra
mkwt g4 feat-g4; ghnone feat-g4
mkwt nup2 feat-nup2 nopush; ghset feat-nup2 125
for b in feat-g1 feat-g2 feat-g3 feat-g4; do git -C "$REMOTE" update-ref -d "refs/heads/$b"; done
G fetch -q --prune
G_TIP="$(tip feat-g1)"
wr --repo "$REPO"
t "upstream gone: matching merged head is REMOVABLE (and says so)" has "$(line_removable g1 feat-g1 121) upstream=gone"
t "upstream gone: non-matching merged head is KEEP" has "$(line_keep g2 feat-g2 'upstream gone: merged pull request head differs from branch tip')"
t "upstream gone: one extra local commit is KEEP" has "$(line_keep g3 feat-g3 'upstream gone: merged pull request head differs from branch tip')"
t "upstream gone: no merged pull request is KEEP" has "$(line_keep g4 feat-g4 'upstream gone: no merged pull request')"
t "upstream never configured is still KEEP no upstream" has "$(line_keep nup2 feat-nup2 'no upstream')"
wr --repo "$REPO" --apply
t "upstream gone apply: exit 0 (a kept branch is not a failed removal)" test "$rc" -eq 0
t "upstream gone apply: the worktree is removed" bash -c '[ ! -d "$1" ]' _ "$WTS/g1"
t "upstream gone apply: the branch is kept (never -D)" branch_exists feat-g1
t "upstream gone apply: says so, with the tip and the pull request" has "worktree removed; branch feat-g1 kept (git does not see it as merged; its tip $G_TIP is the head of merged pull request #121)"
t "upstream gone apply: the other three are untouched" test -d "$WTS/g2" -a -d "$WTS/g3" -a -d "$WTS/g4"
t "upstream gone apply: summary counts the removal" hasre '^wt-reap: removed 1, failed 0, skipped 0, kept '

# 12. index flags that hide edits from git status (assume-unchanged, skip-worktree) ---------------------
HID='index flags hide changes (assume-unchanged or skip-worktree)'
newfx
mkwt ac feat-ac; ghset feat-ac 131; git -C "$WTS/ac" update-index --assume-unchanged ac.txt; echo hidden >>"$WTS/ac/ac.txt"
mkwt acc feat-acc; ghset feat-acc 132
mkwt sw feat-sw; ghset feat-sw 133; git -C "$WTS/sw" update-index --skip-worktree sw.txt; echo hidden >>"$WTS/sw/sw.txt"
mkwt swc feat-swc; ghset feat-swc 134
mkwt lf feat-lf; ghset feat-lf 136
t "flags fixture: plain git status is blind to the assume-unchanged edit" test -z "$(git -C "$WTS/ac" status --porcelain)"
t "flags fixture: plain git status is blind to the skip-worktree edit" test -z "$(git -C "$WTS/sw" status --porcelain)"
wr --repo "$REPO"
t "flags: assume-unchanged edit is KEEP with the new reason" has "$(line_keep ac feat-ac "$HID")"
t "flags: control without the hidden edit is REMOVABLE (assume-unchanged case)" has "$(line_removable acc feat-acc 132)"
t "flags: skip-worktree edit is KEEP with the new reason" has "$(line_keep sw feat-sw "$HID")"
t "flags: control without the hidden edit is REMOVABLE (skip-worktree case)" has "$(line_removable swc feat-swc 134)"
t "flags: a failing index listing is not what kept them (listing works in this run)" no hasre 'index listing failed'
# a shim that fails only the ls-files call
shimls="$tmp/shimls"; mkdir -p "$shimls"
cat >"$shimls/git" <<SH
#!/usr/bin/env bash
for a in "\$@"; do [ "\$a" = ls-files ] && { echo "fake git: ls-files failed" >&2; exit 1; }; done
exec "$shim/git" "\$@"
SH
chmod +x "$shimls/git"
out="$(cd "$cwd0" && env PATH="$shimls:$shim:$PATH" WT_REAP_TEST=1 WT_REAP_GH_PATH="$fakebin" bash "$script" --repo "$REPO" 2>"$tmp/err")"; rc=$?
t "listing fails: the otherwise removable worktree is KEEP with the distinct reason" has "$(line_keep lf feat-lf 'git error: index listing failed')"
wr --repo "$REPO"
t "listing fails: control, same worktree with a working git is REMOVABLE" has "$(line_removable lf feat-lf 136)"
wr --repo "$REPO" --apply
t "flags apply: the hidden edits survive (assume-unchanged)" grep -q hidden "$WTS/ac/ac.txt"
t "flags apply: the hidden edits survive (skip-worktree)" grep -q hidden "$WTS/sw/sw.txt"
t "flags apply: the controls were removed" no test -d "$WTS/acc" -o -d "$WTS/swc"
newfx; mkwt late feat-late; ghset feat-late 135
printf 'git -C "%s/late" update-index --assume-unchanged late.txt; echo hidden >>"%s/late/late.txt"\n' "$WTS" "$WTS" >"$ghd/hook.$(keyof feat-late).2"
wr --repo "$REPO" --apply
t "flags apply: a flag set between the report and the removal is SKIPPED by the re-check" hasre "^SKIPPED $WTS/late feat-late: changed since the report: index flags hide changes"
t "flags apply: ...and its directory with the edit remains" grep -q hidden "$WTS/late/late.txt"

# 13. the base of the merged pull request must be the default branch
newfx
mkwt nb feat-nb; ghsetb feat-nb 141 develop
mkwt nbg feat-nbg; ghsetb feat-nbg 142 develop; git -C "$REMOTE" update-ref -d refs/heads/feat-nbg
mkwt abs feat-abs; printf '[{"number":143,"headRefOid":"%s"}]\n' "$(tip feat-abs)" >"$ghd/resp.$(keyof feat-abs).json"
mkwt emp feat-emp; ghsetb feat-emp 144 ""
mkwt o1 feat-o1; printf '[{"number":145,"headRefOid":"%s","baseRefName":"main"},{"number":146,"headRefOid":"%s","baseRefName":"develop"}]\n' "$(tip feat-o1)" "$(tip feat-o1)" >"$ghd/resp.$(keyof feat-o1).json"
mkwt o2 feat-o2; printf '[{"number":148,"headRefOid":"%s","baseRefName":"develop"},{"number":147,"headRefOid":"%s","baseRefName":"main"}]\n' "$(tip feat-o2)" "$(tip feat-o2)" >"$ghd/resp.$(keyof feat-o2).json"
mkwt ok2 feat-ok2; ghset feat-ok2 149
G fetch -q --prune
wr --repo "$REPO"
t "base: merged into a non-default base is KEEP with its own reason" has "$(line_keep nb feat-nb 'merged into a non-default base')"
t "base: ...also when the upstream is gone" has "$(line_keep nbg feat-nbg 'upstream gone: merged into a non-default base')"
t "base: a missing baseRefName does not qualify (KEEP, own reason)" has "$(line_keep abs feat-abs 'merged pull request has no base branch')"
t "base: an empty baseRefName does not qualify (KEEP, own reason)" has "$(line_keep emp feat-emp 'merged pull request has no base branch')"
t "base: two PRs with the same head, default base first, is REMOVABLE with that PR" has "$(line_removable o1 feat-o1 145)"
t "base: two PRs with the same head, default base second, is REMOVABLE with that PR" has "$(line_removable o2 feat-o2 147)"
t "base: a PR into the default branch is REMOVABLE" has "$(line_removable ok2 feat-ok2 149)"
t "base: gh was asked for baseRefName" grep -qF -- "number,headRefOid,baseRefName" "$GH_LOG"
G remote set-head origin -d
wr --repo "$REPO"
t "base: origin/HEAD unset is KEEP and the reason says how to set it" has "$(line_keep ok2 feat-ok2 'origin/HEAD is not set (run: git remote set-head origin --auto)')"
G remote set-head origin main

# 14. more stash, path and symlink cases
newfx
mkwt st3 feat-st3; echo z >>"$WTS/st3/st3.txt"; git -C "$WTS/st3" stash push -q -m "saved work"; ghset feat-st3 151
mkwt "sp ace" feat-sp; ghset feat-sp 152
mkwt sl feat-sl; ghset feat-sl 153
ln -s "$WTS/sl" "$tmp/sl-link"
mkwt ok3 feat-ok3; ghset feat-ok3 154
t "stash fixture: the entry has the 'On <branch>:' form" bash -c 'G=$(git -C "$1" stash list --format=%gs); [ "$G" = "On feat-st3: saved work" ]' _ "$REPO"
wr --repo "$REPO"
t "stash: the 'On <branch>:' form is KEEP" has "$(line_keep st3 feat-st3 'stash entry references the branch')"
t "path with a space: REMOVABLE" has "$(line_removable 'sp ace' feat-sp 152)"
t "path with a space: the other paths are unaffected" has "$(line_removable ok3 feat-ok3 154)"
WR_CWD="$tmp/sl-link"; wr --repo "$REPO"
t "symlinked path: a current directory reached through a symlink is KEEP" has "$(line_keep sl feat-sl 'current directory is inside it')"
WR_CWD="$cwd0"
wr --repo "$REPO" --apply
t "path with a space apply: removed" no test -d "$WTS/sp ace"
t "stash apply: the worktree with the stash is kept" test -d "$WTS/st3"

# 15. origin/HEAD present only as a plain commit ref (not a symbolic ref): the default branch is unknown
newfx
G push -q origin main:develop; git -C "$REMOTE" symbolic-ref HEAD refs/heads/develop
G remote set-head origin -d; G update-ref refs/remotes/origin/HEAD "$(G rev-parse refs/remotes/origin/main)"
mkwt pr1 feat-pr1; ghset feat-pr1 161
t "plain-ref fixture: origin/HEAD resolves but is not a symbolic ref" bash -c 'git -C "$1" rev-parse --verify -q refs/remotes/origin/HEAD >/dev/null && ! git -C "$1" symbolic-ref -q refs/remotes/origin/HEAD >/dev/null' _ "$REPO"
wr --repo "$REPO"
t "plain-ref origin/HEAD: a merged PR into the guessed main is KEEP with the unset reason" has "$(line_keep pr1 feat-pr1 'origin/HEAD is not set (run: git remote set-head origin --auto)')"
G update-ref -d refs/remotes/origin/HEAD; G remote set-head origin develop
wr --repo "$REPO"
t "plain-ref control: a real symbolic origin/HEAD on develop makes the main-based PR KEEP as non-default" has "$(line_keep pr1 feat-pr1 'merged into a non-default base')"

# 7. whole-suite checks over what the tool ran ---------------------------------------------------------
bad_flags="$(awk -F "$US" '{
  scan = 0; for (i = 1; i <= NF; i++) { if ($i == "--") break; if (($i == "worktree" && $(i + 1) == "remove") || $i == "branch") scan = 1 }
  if (scan) for (i = 1; i <= NF; i++) { if ($i == "--") break; if ($i == "--force" || $i ~ /^-[a-zA-Z]*[fD][a-zA-Z]*$/) print $0 }
}' "$REC_GIT_LOG")"
t "git was never passed --force, -f or -D for a worktree or branch removal" test -z "$bad_flags"
t "...and removals were recorded at all (the check is not vacuous)" bash -c 'grep -q "worktree.remove" "$1" && grep -q "branch.-d" "$1"' _ "$REC_GIT_LOG"
t "rm was only used inside the tool's own temporary directory" bash -c '! grep -v -F "$2" "$1" | grep -q .' _ "$REC_RM_LOG" "$TMPDIR/"
t "the fake gh log contains only pr list calls (whole suite)" bash -c '! grep -v "^pr${2}list${2}" "$1" | grep -q . && [ -s "$1" ]' _ "$GH_ALL" "$US"
t "every gh run went through the fake (the tripwire blocked nothing)" bash -c '! grep -q "^block" "$1" && grep -q "^exec" "$1"' _ "$SHIM_LOG"

# 16. --pr: land one merged pull request (/land) ----------------------------------------------------
# A second fake gh takes the first one's place (the tripwire only lets that path run): `pr view` applies the
# tool's own --jq filter to a fixture, `pr list --state open` replays per-branch fixtures.
cp "$fakebin/gh" "$tmp/gh.default"   # the default-mode fake, for the default-mode cases below
cat >"$fakebin/gh" <<GH
#!/usr/bin/env bash
d="$ghd"
GH
cat >>"$fakebin/gh" <<'GH'
printf '%s ' "$@" >>"$d/calls.log"; echo >>"$d/calls.log"
[ -e "$d/fail" ] && exit 1
verb="$1 $2"; num="${3:-}"; jqf=""; head=""; base=""; prev=""
for a in "$@"; do case "$prev" in --jq) jqf="$a" ;; --head) head="$a" ;; --base) base="$a" ;; esac; prev="$a"; done
[ -e "$d/hook" ] && bash "$d/hook" "$verb"
case "$verb" in
  "pr view") jq -r "$jqf" "$d/pr.$num.json" ;;
  "pr list") if [ -n "$head" ]; then f="$d/open-head.$(printf %s "$head" | sha1sum | cut -c1-12)"; else f="$d/open-base.$(printf %s "$base" | sha1sum | cut -c1-12)"; fi
             if [ -e "$f" ]; then jq -r "$jqf" "$f"; else echo '[]' | jq -r "$jqf"; fi ;;
  *) exit 1 ;;
esac
GH
chmod +x "$fakebin/gh"
# like the real one: with no crontab it says so and exits 1
printf '#!/usr/bin/env bash\n[ -e "%s/crontab" ] || { echo "no crontab for test" >&2; exit 1; }\ncat "%s/crontab"\n' "$ghd" "$ghd" >"$shim/crontab"
cat >"$shim/docker" <<SH
#!/usr/bin/env bash
case "\$1" in
  ps) [ -e "$ghd/docker.json" ] && echo c0ffee ;;
  inspect) cat "$ghd/docker.json" ;;
esac
exit 0
SH
chmod +x "$shim/crontab" "$shim/docker"
rm -rf "$HOME/.config/wt-reap"
export WT_REAP_RECENT_SECONDS=0

srv="$fx/srv"
# prfx [BASE]: fresh fixture plus a "server" clone that merges pull requests on the remote
prfx() {
  local base="${1:-main}"
  newfx; rm -rf "$HOME/.agents" "$HOME/.config/x" "$HOME/.config/systemd" "$HOME/.local" "$HOME/.omp" "$HOME/.claude-personal" "$HOME/.codex" "$HOME/.hermes" "$HOME/.config/opencode" "$HOME/wt"
  rm -f "$HOME/.zshrc" "$HOME/.zprofile" "$HOME/.zshenv" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.profile"
  if [ "$base" != main ]; then
    G switch -q -c "$base"; G push -q -u origin "$base"
    git -C "$REMOTE" symbolic-ref HEAD "refs/heads/$base"; G remote set-head origin "$base"
  fi
  git clone -q "$REMOTE" "$srv" 2>/dev/null; git -C "$srv" switch -q "$base" 2>/dev/null
  BASE="$base"
}
prjson() { # N BRANCH SHA MERGE [STATE] [CROSS]
  jq -n --arg st "${5:-MERGED}" --arg h "$2" --arg s "$3" --arg b "$BASE" --arg m "$4" --argjson x "${6:-false}" --arg t "title $1" \
     --arg hl "$(G log -1 --format=%s "$3" 2>/dev/null)" \
     '{state:$st,headRefName:$h,headRefOid:$s,baseRefName:$b,mergeCommit:{oid:$m},isCrossRepository:$x,title:$t,commits:[{oid:$s,messageHeadline:$hl}]}' >"$ghd/pr.$1.json"
}
# mergepr N BRANCH KIND: merge the pushed BRANCH into BASE on the remote and write the PR fixture
mergepr() {
  local n="$1" b="$2" kind="${3:-squash}" sha mc
  sha="$(tip "$b")"
  git -C "$srv" fetch -q origin; git -C "$srv" reset -q --hard "origin/$BASE"
  case "$kind" in
    squash) git -C "$srv" merge -q --squash "$sha" >/dev/null; git -C "$srv" commit -q -m "title $n (#$n)" ;;
    rebase) git -C "$srv" commit -q --allow-empty -m "unrelated $n"; git -C "$srv" cherry-pick "$(git -C "$srv" merge-base HEAD "$sha")..$sha" >/dev/null ;;
    merge)  git -C "$srv" merge -q --no-ff -m "Merge pull request #$n" "$sha" ;;
  esac
  mc="$(git -C "$srv" rev-parse HEAD)"; git -C "$srv" push -q origin "HEAD:$BASE"
  prjson "$n" "$b" "$sha" "$mc"
}
# one N [KIND]: worktree wN on branch feat-N, pushed and merged as PR N
one() { mkwt "w$1" "feat-$1"; mergepr "$1" "feat-$1" "${2:-squash}"; W="$WTS/w$1"; B="feat-$1"; }
land() { local n="$1"; shift; wr --repo "$REPO" --pr "$n" "$@"; }
kept() { has "KEEP $W $B $1"; }
keptre() { hasre "^KEEP .* $B .*$1"; }
intact() { [ -d "$W" ] && branch_exists "$B"; }
gone() { [ ! -e "$W" ] && ! branch_exists "$B"; }
# keeps LABEL REASON-REGEX: report says KEEP with that reason, and --apply leaves worktree and branch
keeps() {
  land 1; t "pr $1: KEEP with the reason" keptre "$2"
  land 1 --apply; t "pr $1: --apply leaves the worktree and branch" intact
}

# Other work on the machine must not change a result: the check looks only at this suite's own processes (a
# test-only input, like WT_REAP_RECENT_SECONDS). Without it a hidden process of any program keeps every case.
export WT_REAP_PROC_UNDER=$$
# a hidden process that is not this suite's: its parent is gone before it hides
stranger() {
  rm -f "$tmp/up"
  (python3 -c 'import ctypes,os,sys,time
while os.getppid()==int(sys.argv[2]): time.sleep(0.01)
c=ctypes.CDLL(None); c.prctl(15,b"stranger",0,0,0); c.prctl(4,0,0,0,0); open(sys.argv[1],"w").write(str(os.getpid())); time.sleep(120)' "$tmp/up" "$BASHPID" </dev/null >/dev/null 2>&1 &)
  for _ in $(seq 200); do [ -s "$tmp/up" ] && break; sleep 0.1; done
  xpid="$(cat "$tmp/up")"; t "pr stranger: the outside process is up" test -n "$xpid"
}
prfx; one 1; stranger; land 1
t "pr a hidden process from outside the suite changes no result here" has "REMOVABLE $W $B pr=1"
WT_REAP_PROC_UNDER= land 1 --apply
t "pr ...and without the test input it keeps, as on a real machine" hasre "^KEEP .*cannot tell: process [0-9]+ .* of this user cannot be inspected"
t "pr ...and nothing is removed" intact
kill "$xpid" 2>/dev/null

# merge styles: worktree removed, branch deleted, tip saved, primary fast-forwarded
for kind in squash rebase merge; do
  prfx; one 1 "$kind"; sha="$(tip "$B")"; main0="$(G rev-parse main)"
  land 1
  t "pr $kind: report is REMOVABLE" has "REMOVABLE $W $B pr=1"
  t "pr $kind: report says the primary would be updated" hasre '^primary: would update '
  t "pr $kind: report removes nothing and moves no local branch" test -d "$W" -a "$(G rev-parse main)" = "$main0" -a "$(tip "$B")" = "$sha"
  : >"$REC_GIT_LOG"; : >"$REC_RM_LOG"; land 1 --apply
  t "pr $kind: apply removes the worktree and branch" gone
  t "pr $kind: the tip is saved as refs/landed" test "$(G rev-parse -q --verify "refs/landed/$B")" = "$sha"
  t "pr $kind: the restore command is printed" has "restore: git -C $REPO branch feat-1 $sha"
  t "pr $kind: the primary is fast-forwarded" test "$(G rev-parse main)" != "$main0" -a "$(G rev-parse main)" = "$(G rev-parse origin/main)"
  t "pr $kind: no force, reset, stash, clean, checkout or remote delete was run" bash -c 'grep -q "worktree.remove" "$1" && ! tr "$2" " " <"$1" | grep -Eq "(^| )(--force|-f|-D|--delete|reset|clean|checkout|switch|push|stash (push|save|pop|drop))( |$)"' _ "$REC_GIT_LOG" "$US"
  t "pr $kind: rm only in the tool temporary directory" bash -c '! grep -v -F "$2" "$1" | grep -q .' _ "$REC_RM_LOG" "$TMPDIR/"
done

prfx; one 1; land 1 --apply; land 1 --apply
t "pr rerun after success: exit 0 and nothing left to remove" test "$rc" -eq 0
t "pr rerun: says the branch is already gone" has "none - feat-1: no local branch or worktree"

# not merged: nothing touched, not even a fetch
prfx; mkwt w1 feat-1; prjson 1 feat-1 "$(tip feat-1)" - OPEN; W="$WTS/w1"; B=feat-1; before="$(snap)"
land 1 --apply
t "pr unmerged: exit 3 and says so" bash -c '[ "$1" = 3 ] && grep -q "not merged" <<<"$2"' _ "$rc" "$out"
t "pr unmerged: nothing changed" test "$before" = "$(snap)"
prfx; one 1; : >"$ghd/fail"; land 1 --apply
t "pr gh unavailable: exit 10, nothing removed" test "$rc" -eq 10 -a -d "$W"
wr --repo "$REPO" --pr 1 --include-ignored; t "pr: --include-ignored is refused with --pr" bash -c '[ "$1" = 2 ] && grep -q -- "--include-ignored cannot" <<<"$2"' _ "$rc" "$err"
wr --repo "$REPO" --pr abc; t "pr: a non-number is a usage error" bash -c '[ "$1" = 2 ] && grep -q -- "--pr <n>" <<<"$2"' _ "$rc" "$err"

prfx; one 1; echo more >>"$W/w1.txt"; git -C "$W" commit -q -am "after merge"
keeps "extra local commit" "is not the PR head.*after merge"
prfx; one 1; G worktree remove "$W"; G update-ref "refs/heads/$B" "$(G commit-tree -m reused "main^{tree}" -p main)"
land 1 --apply
t "pr reused branch without a worktree: KEEP" hasre "^KEEP - $B .*is not the PR head"
t "pr reused branch without a worktree: branch survives" branch_exists "$B"
prfx; one 1; G worktree remove "$W"; land 1
t "pr branch without a worktree: REMOVABLE" has "REMOVABLE - $B pr=1"
land 1 --apply; t "pr branch without a worktree: deleted" no branch_exists "$B"
prfx; mkwt w1 feat-1; W="$WTS/w1"; B=feat-1; prjson 1 feat-1 "$(G rev-parse main)" "$(G rev-parse main)" MERGED true
keeps "fork with a same-named local branch" "is not the PR head"

prfx; one 1; git -C "$srv" revert --no-edit HEAD >/dev/null; git -C "$srv" push -q origin HEAD:main
keeps "reverted merge" "reverted on origin/main"
prfx; one 1; git -C "$srv" commit -q --allow-empty -m 'Revert "title 1 (#1)"'; git -C "$srv" push -q origin HEAD:main
keeps "reverted by subject" "reverted on origin/main"
prfx; one 1; git -C "$srv" commit -q --allow-empty -m 'undo' -m 'Reverts o/r#1'; git -C "$srv" push -q origin HEAD:main
keeps "reverted by PR reference" "reverted on origin/main"
prfx; one 1; prjson 1 "$B" "$(tip "$B")" "$(tip "$B")"
keeps "merge commit not on the base" "is not on origin/main"

prfx; one 1; echo '[{"number":9}]' >"$ghd/open-head.$(keyof "$B")"
keeps "second open PR" "open pull request #9"
prfx; one 1; echo '[{"number":8}]' >"$ghd/open-base.$(keyof "$B")"
keeps "base of an open PR" "base of open pull request #8"
for name in dev develop staging production release/1.2; do
  prfx; mkwt w1 "$name"; mergepr 1 "$name"; W="$WTS/w1"; B="$name"
  keeps "$name as head" "long-lived branch"
done

prfx; one 1; echo x >>"$W/w1.txt"; keeps "dirty" "uncommitted changes"
prfx; one 1; echo x >"$W/u.txt"; keeps "untracked" "untracked files"
prfx; one 1; echo S=1 >"$W/.env"; keeps "unique .env" "secret-looking.*\.env"
prfx; one 1; echo n >"$W/note.log"; keeps "unique ignored file" "ignored files present.*note.log"
prfx; echo S=1 >"$REPO/.env"; one 1; cp "$REPO/.env" "$W/.env"; land 1
t "pr .env identical to the primary's copy: REMOVABLE" hasre "^REMOVABLE $W $B pr=1"
land 1 --apply; t "pr identical .env: removed, the primary's copy stays" test ! -e "$W" -a "$(cat "$REPO/.env" 2>/dev/null)" = S=1
prfx; echo S=1 >"$REPO/.env"; one 1; ln -s "$REPO/.env" "$W/.env"; keeps ".env symlinked from the primary" "secret-looking"
prfx; echo S=1 >"$REPO/.env"; one 1; ln "$REPO/.env" "$W/.env"; keeps ".env hard-linked to the primary" "secret-looking"

prfx; one 1; mkdir -p "$HOME/.agents" "$fx/shared"; ln -s "$fx/shared" "$HOME/.agents/cmds"; ln -s "$W/w1.txt" "$fx/shared/c.md"
keeps "live link through a linked directory" "live link.*c\.md"
prfx; one 1; mkdir -p "$HOME/.local/bin"; ln -s "$W" "$HOME/.local/bin/tool"; keeps "link in ~/.local/bin" "live link.*tool"
prfx; one 1; mkdir -p "$HOME/.claude-personal"; ln -s "$W/w1.txt" "$HOME/.claude-personal/a.md"; keeps "link in ~/.claude*" "live link.*a\.md"
prfx; one 1; mkdir -p "$HOME/.config/systemd/user"; printf '[Service]\nExecStart=%s/w1.txt\n' "$W" >"$HOME/.config/systemd/user/x.service"
keeps "systemd unit naming the path" "named in.*x\.service"
prfx; one 1; echo "* * * * * $W/run" >"$ghd/crontab"; keeps "crontab naming the path" "named in.*crontab"
prfx; one 1; G config core.hooksPath "$W/hooks"; keeps "core.hooksPath" "core.hooksPath"
prfx; one 1; mkdir -p "$HOME/.omp"; printf '{"p":"%s-other"}\n' "$W" >"$HOME/.omp/s.json"; land 1
t "pr a settings file naming a longer sibling path is not a hit" hasre "^REMOVABLE $W "

prfx; one 1; (cd "$W" && exec sleep 60) & spid=$!; sleep 0.3; keeps "process inside" "in use by process $spid"; kill "$spid"; wait "$spid" 2>/dev/null
prfx; one 1; (cd "$fx" && exec sleep 60 3<"$W/w1.txt") & spid=$!; sleep 0.3; keeps "open file" "in use by process $spid"; kill "$spid"; wait "$spid" 2>/dev/null
prfx; one 1; printf '[{"Name":"/web","Mounts":[{"Source":"%s/sub"}]}]\n' "$W" >"$ghd/docker.json"; keeps "docker bind mount" "docker container web"
prfx; one 1; export WT_REAP_RECENT_SECONDS=600; keeps "recently modified file" "modified in the last"; export WT_REAP_RECENT_SECONDS=0
prfx; one 1; G worktree lock "$W"; keeps "lock" "locked"
prfx; one 1; : >"$(git -C "$W" rev-parse --absolute-git-dir)/index.lock"; keeps "index.lock" "index\.lock"
prfx; one 1; echo z >>"$W/w1.txt"; git -C "$W" stash push -q; keeps "stash" "stash entry"
prfx; one 1; G worktree add -q --detach "$WTS/other" main; gd="$(git -C "$WTS/other" rev-parse --absolute-git-dir)"
mkdir "$gd/rebase-merge"; echo "refs/heads/$B" >"$gd/rebase-merge/head-name"; keeps "rebased elsewhere" "being rebased or bisected"
rm -r "$gd/rebase-merge"; echo "$B" >"$gd/BISECT_START"; keeps "bisected elsewhere" "being rebased or bisected"
prfx; one 1; G worktree remove "$W"; G switch -q "$B"; land 1 --apply
t "pr branch checked out in the primary: KEEP" hasre "^KEEP - $B .*checked out in the primary"
t "pr branch checked out in the primary: survives" branch_exists "$B"
prfx; one 1; WR_CWD="$W"; land 1; WR_CWD="$cwd0"
t "pr session inside the worktree: KEEP with that reason" kept "current directory is inside it"

# odd paths
prfx; mkwt 'sp ace' feat-1; mergepr 1 feat-1; land 1 --apply
t "pr path with a space: removed" test ! -e "$WTS/sp ace"
prfx; nl=$'new\nline'; mkwt x feat-1; G worktree move "$WTS/x" "$WTS/$nl"; mergepr 1 feat-1; land 1
t "pr path with a newline: printed quoted on one line" hasre 'REMOVABLE .*new\\nline'
land 1 --apply; t "pr path with a newline: removed" test ! -e "$WTS/$nl"

# interruption and failure between steps
prfx; one 1; rm "$W/w1.txt"; keeps "half-removed worktree (files missing)" "removal may have been interrupted"
prfx; echo '/worktrees/' >>"$REPO/.git/info/exclude"; G worktree add -q -b feat-1 "$REPO/worktrees/w1" main; W="$REPO/worktrees/w1"; B=feat-1
echo a >"$W/a"; git -C "$W" add a; git -C "$W" commit -q -m a; G push -q origin feat-1; mergepr 1 feat-1; rm "$W/.git"
keeps "half-removed nested worktree (.git gone)" "\.git link"
prfx; one 1; sha="$(tip "$B")"; G update-ref "refs/landed/$B" "$sha"; G worktree remove "$W"; land 1 --apply
t "pr rerun after an interruption between steps: finishes" no branch_exists "$B"
prfx; one 1; sha="$(tip "$B")"; old="$(G rev-parse main)"; G update-ref "refs/landed/$B" "$old"; land 1 --apply
t "pr an older saved tip is not overwritten" test "$(G rev-parse "refs/landed/$B")" = "$old" -a "$(G rev-parse -q --verify "refs/landed/$B-${sha:0:12}")" = "$sha"
prfx; one 1
cat >"$ghd/hook" <<H
[ "\$1" = "pr view" ] || exit 0
n=\$(( \$(cat "$ghd/n" 2>/dev/null || echo 0) + 1 )); echo \$n >"$ghd/n"
[ \$n -eq 2 ] && echo late >"$W/late.txt"
exit 0
H
land 1 --apply
t "pr change between report and removal: SKIPPED" hasre "^SKIPPED .*untracked"
t "pr change between report and removal: intact" intact
prfx; git init -q "$fx/sub"; echo s >"$fx/sub/s"; git -C "$fx/sub" add s; git -C "$fx/sub" commit -q -m s
mkwt w1 feat-1; W="$WTS/w1"; B=feat-1; git -C "$W" submodule --quiet add "$fx/sub" sm 2>/dev/null; git -C "$W" commit -q -m sm; git -C "$W" push -q; mergepr 1 feat-1
land 1 --apply
t "pr submodule: git's refusal is reported" hasre "^FAILED .*submodule"
t "pr submodule: intact, exit 1" test "$rc" -eq 1 -a -d "$W"

# the primary checkout
incoming() { # PATH: add PATH to the base on the remote
  mkdir -p "$(dirname "$srv/$1")"; echo remote >"$srv/$1"; git -C "$srv" add -f -- "$1"; git -C "$srv" commit -q -m in; git -C "$srv" push -q origin "HEAD:$BASE"
}
blocked() { # LABEL FILE-REGEX
  land 1; t "pr $1: report says NOT UPDATED" hasre '^primary: NOT UPDATED: '
  t "pr $1: the file is named" hasre "overlapping files: .*$2"
  local before; before="$(G rev-parse HEAD)"; land 1 --apply
  t "pr $1: primary not moved, cleanup still done" test "$(G rev-parse HEAD)" = "$before" -a ! -e "$W"
  t "pr $1: no pull line is printed" bash -c '! grep -Eq "^run yourself|git .* pull " <<<"$1"' _ "$out"
  t "pr $1: what to do first is said, then /land again" hasre '^  do first: move or commit .*run /land again'
}
prfx; one 1; incoming x.log; echo mine >"$REPO/x.log"; blocked "ignored file in the primary" "x\.log"
t "pr ignored clash: the local file survives" test "$(cat "$REPO/x.log")" = mine
prfx; one 1; incoming d.log/f; echo mine >"$REPO/d.log"; blocked "ignored file where a directory arrives" "d\.log"
prfx; one 1; incoming y.log; mkdir "$REPO/y.log"; echo mine >"$REPO/y.log/k"; blocked "ignored directory where a file arrives" "y\.log"
prfx; one 1; incoming u.txt; echo mine >"$REPO/u.txt"; blocked "untracked clash" "u\.txt"
prfx; one 1; echo dirty >>"$REPO/README"; incoming README; blocked "dirty overlap" "README"
prfx; one 1; echo dirty >>"$REPO/README"; land 1 --apply
t "pr dirty without overlap: updated, edit kept" test "$(G rev-parse HEAD)" = "$(G rev-parse origin/main)" -a "$(tail -1 "$REPO/README")" = dirty
prfx; one 1; G switch -q -c elsewhere; land 1 --apply
t "pr primary not on base: reported" hasre '^primary: NOT UPDATED: .*on elsewhere, not main'
t "pr primary not on base: branch unchanged, cleanup done" test "$(G symbolic-ref --short HEAD)" = elsewhere -a ! -e "$W"
prfx; one 1; G commit -q --allow-empty -m local; land 1 --apply
t "pr primary diverged: reported" hasre '^primary: NOT UPDATED: .*cannot fast-forward'
prfx trunk2; one 1; land 1 --apply
t "pr non-main default: removed and primary updated" test ! -e "$W" -a "$(G rev-parse trunk2)" = "$(G rev-parse origin/trunk2)"
prfx; one 1; land 1 --json
t "pr --json: entries for the worktree and the primary" bash -c 'jq -e ".[0].verdict == \"REMOVABLE\" and .[0].pr == 1 and .[-1].primary == \"would update\"" >/dev/null <<<"$1"' _ "$out"
# a root that holds the worktree is still scanned
prfx; mkdir -p "$HOME/.config/x"; G worktree add -q -b feat-1 "$HOME/.config/x/w1" main; W="$HOME/.config/x/w1"; B=feat-1
echo a >"$W/a"; git -C "$W" add a; git -C "$W" commit -q -m a; G push -q origin feat-1; mergepr 1 feat-1; ln -s "$W/a" "$HOME/.config/x/link"
keeps "link beside a worktree inside a scanned root" "live link.*x/link"

# processes of other users cannot be inspected: said, not guessed
if ! isroot; then prfx; one 1; land 1; t "pr unreadable processes are reported as unknown" hasre '^unknown: [0-9]+ processes of other users could not be inspected'; fi

# the pull request is pinned: a different head at the re-check stops the removal
prfx; one 1
cat >"$ghd/hook" <<H
[ "\$1" = "pr view" ] || exit 0
n=\$(( \$(cat "$ghd/n" 2>/dev/null || echo 0) + 1 )); echo \$n >"$ghd/n"
[ \$n -eq 2 ] && sed -i 's/"headRefOid": "[0-9a-f]*"/"headRefOid": "1111111111111111111111111111111111111111"/' "$ghd/pr.1.json"
exit 0
H
land 1 --apply
t "pr head changed between report and removal: SKIPPED" hasre '^SKIPPED .*the pull request changed'
t "pr head changed between report and removal: intact" intact

# a git that runs $ghd/race before a chosen subcommand, for the gaps between a check and its action
cat >"$shim/git" <<SH
#!/usr/bin/env bash
log="\${REC_GIT_LOG:-/dev/null}"; race="$ghd/race"
SH
cat >>"$shim/git" <<'SH'
line=""; for a in "$@"; do line+="$a$(printf '\037')"; done; printf '%s\n' "$line" >>"$log"
if [ -e "$race" ]; then . "$race"; fi
exec /usr/bin/git "$@"
SH
chmod +x "$shim/git"
prfx; one 1; G worktree remove "$W"; moved="$(G commit-tree -m moved "$(tip "$B")^{tree}" -p "$(tip "$B")")"
cat >"$ghd/race" <<R
case "\$*" in *"update-ref --no-deref -d refs/heads/$B"*) /usr/bin/git -C "$REPO" update-ref "refs/heads/$B" "$moved" ;; esac
R
land 1 --apply
t "pr branch moved just before deletion: compare-and-delete keeps it" test "$(tip "$B")" = "$moved" -a "$rc" -eq 1
t "pr branch moved just before deletion: said" hasre "^branch $B failed: git would not delete"
prfx; one 1; : >"$REC_GIT_LOG"
cat >"$ghd/race" <<'R'
case " $* " in *" merge --ff-only "*) echo "refused by policy" >&2; exit 1 ;; esac
R
land 1 --apply
t "pr refused update: reported, cleanup still done, exit 0" bash -c '[ "$1" = 0 ] && [ ! -e "$2" ] && grep -q "^primary: NOT UPDATED: git refused the update: refused by policy" <<<"$3"' _ "$rc" "$W" "$out"
t "pr refused update: the line to run is this tool again, with every check" has "run yourself: $(printf '%q ' "$script" --repo "$REPO" --pr 1 --apply | sed 's/ $//')"
t "pr refused update: no pull line" bash -c '! grep -Eq "git .* pull " <<<"$1"' _ "$out"
t "pr refused update: tried once, not retried" test "$(tr "$US" ' ' <"$REC_GIT_LOG" | grep -c ' merge --ff-only ')" -eq 1
rm "$ghd/race"; land 1 --apply
t "pr refused update: running that line afterwards updates the primary" test "$(G rev-parse main)" = "$(git -C "$srv" rev-parse main)"
prfx; one 1; land 1 --apply --json; prfx; one 1
cat >"$ghd/race" <<'R'
case " $* " in *" merge --ff-only "*) exit 1 ;; esac
R
land 1 --apply --json
t "pr refused update: --json carries the same line" bash -c 'jq -e --arg c "$2" ".[-1].command == \$c" <<<"$1" >/dev/null' _ "$out" "$(printf '%q ' "$script" --repo "$REPO" --pr 1 --apply | sed 's/ $//')"

# between the comparison and the update: WHAT runs when the update's own comparison asks for the incoming paths
meanwhile() { rm -f "$ghd/mn"; cat >"$ghd/race" <<R
case " \$* " in *" diff --name-only "*) n=\$(( \$(cat "$ghd/mn" 2>/dev/null || echo 0) + 1 )); echo \$n >"$ghd/mn"; [ \$n -ne 2 ] || { $1; } ;; esac
R
}
prfx; one 1; main0="$(G rev-parse main)"; meanwhile "/usr/bin/git -C '$REPO' switch -qc mywork"; land 1 --apply
t "pr primary switched away before the update: that branch is not moved" test "$(G rev-parse mywork)" = "$main0" -a "$(G rev-parse main)" = "$main0"
t "pr primary switched away before the update: said" hasre '^primary: NOT UPDATED: .*no longer on main'
prfx; one 1; echo REAL >"$REPO/.env"; seen="$(git -C "$srv" rev-parse HEAD)"
meanwhile "echo ph >'$srv/.env'; /usr/bin/git -C '$srv' add -f .env; /usr/bin/git -C '$srv' commit -qm env; /usr/bin/git -C '$srv' push -q origin HEAD:main; /usr/bin/git -C '$REPO' fetch -q"
land 1 --apply
t "pr newer commits fetched before the update: only the compared commit arrives" test "$(G rev-parse main)" = "$seen"
t "pr newer commits fetched before the update: the ignored .env survives" test "$(cat "$REPO/.env")" = REAL
rm -f "$ghd/race"

prfx; one 1; G pull -q --ff-only; G commit -q --allow-empty -m local; land 1
t "pr primary ahead of origin: not called up to date" hasre '^primary: NOT UPDATED: .*commits that are not on origin/main'
prfx; git init -q "$fx/sub"; echo s >"$fx/sub/s"; git -C "$fx/sub" add s; git -C "$fx/sub" commit -q -m s
git -C "$srv" submodule --quiet add "$fx/sub" sm 2>/dev/null; git -C "$srv" commit -q -m sm; git -C "$srv" push -q; G pull -q; G submodule --quiet update --init 2>/dev/null
one 1; git -C "$fx/sub" commit -q --allow-empty -m s2; git -C "$srv" pull -q; git -C "$srv/sm" pull -q 2>/dev/null; git -C "$srv" commit -q -am bump; git -C "$srv" push -q
land 1
t "pr primary: an incoming submodule bump is not a local-file overlap" hasre '^primary: would update '

# agent config folders and shell startup files
# named LABEL FILE TEXT: FILE under HOME holding TEXT keeps the worktree and is named
named() {
  prfx; one 1; mkdir -p "$(dirname "$HOME/$2")"; printf '%s\n' "${3//@W@/$W}" >"$HOME/$2"
  keeps "$1" "named in $HOME/$2\$"
}
named "codex config" .codex/config.toml '[projects."@W@"]'
named "hermes profile config" .hermes/profiles/coder/config.yaml 'external_dirs: [@W@/skills]'
named "opencode plugin code" .config/opencode/plugins/p.ts 'const dir = "@W@"'
for rc_file in .zshrc .zprofile .zshenv .bashrc .bash_profile .profile; do
  named "$rc_file" "$rc_file" 'export PATH=@W@/bin:$PATH'
done
for where in .codex .hermes/profiles/coder; do
  prfx; one 1; mkdir -p "$HOME/$where"; ln -s "$W/w1.txt" "$HOME/$where/linked"; keeps "link in ~/$where" "live link: .*$where/linked"
done
prfx; one 1; ln -s "$W/w1.txt" "$HOME/.zshrc"; keeps "shell startup file linked into it" "live link: .*\.zshrc"

# the ~ and $HOME forms, for a worktree under HOME, stopping at a path boundary
hw() { prfx; mkdir -p "$HOME/wt"; G worktree add -q -b feat-1 "$HOME/wt/w1" main; W="$HOME/wt/w1"; B=feat-1
       echo a >"$W/a"; git -C "$W" add a; git -C "$W" commit -q -m a; G push -q origin feat-1; mergepr 1 feat-1; }
for form in '~' '$HOME' '${HOME}'; do
  hw; printf 'cd %s/wt/w1\n' "$form" >"$HOME/.zshrc"; keeps "$form form in a startup file" "named in .*\.zshrc"
done
hw; mkdir -p "$HOME/.codex"; printf 'cd ~/wt/w1-2 $HOME/wt/w1.old %s-2\n' "$W" >"$HOME/.zshrc"; cp "$HOME/.zshrc" "$HOME/.codex/config.toml"; land 1
t "pr sibling paths in startup and codex text are not hits" hasre "^REMOVABLE $W "

# unreadable config: unknown, and the worktree is kept
if ! isroot; then
  for f in .codex/config.toml .hermes/config.yaml .config/opencode/opencode.json .zshrc; do
    prfx; one 1; mkdir -p "$(dirname "$HOME/$f")"; echo x >"$HOME/$f"; chmod 000 "$HOME/$f"
    keeps "unreadable ~/$f" "unknown: cannot read $HOME/$f\$"; chmod 600 "$HOME/$f"
  done
  prfx; one 1; mkdir -p "$HOME/.hermes/profiles/x"; chmod 000 "$HOME/.hermes/profiles/x"
  keeps "unreadable hermes profile folder" "unknown: cannot read $HOME/.hermes/profiles/x\$"; chmod 700 "$HOME/.hermes/profiles/x"
fi

# sessions, logs, caches, databases and node_modules are skipped by name
prfx; one 1
for d in .codex/sessions .codex/log .hermes/logs .hermes/cache .hermes/hermes-agent/node_modules; do mkdir -p "$HOME/$d"; printf '{"p":"%s"}\n' "$W" >"$HOME/$d/s.json"; done
printf '%s\n' "$W" >"$HOME/.hermes/state.db"; land 1
t "pr transcripts, logs, caches and databases naming the path are not hits" hasre "^REMOVABLE $W "
mkdir -p "$HOME/.codex"; printf '%s\n' "$W" >"$HOME/.codex/config.toml"; land 1
t "pr only the file's path is printed, never its text" bash -c 'grep -q "named in" <<<"$1" && ! grep -q SECRETVALUE <<<"$1"' _ "$out"
printf 'token=SECRETVALUE %s\n' "$W" >"$HOME/.codex/config.toml"; land 1
t "pr file contents stay out of the report" bash -c 'grep -q "named in" <<<"$1" && ! grep -q SECRETVALUE <<<"$1"' _ "$out"

# --- nothing is removed on doubt --------------------------------------------------------------------------
cp "$shim/docker" "$tmp/docker.ok"; cp "$shim/crontab" "$tmp/crontab.ok"
# failing TOOL BODY: TOOL is installed but fails
failing() { printf '#!/usr/bin/env bash\n%s\n' "$2" >"$shim/$1"; chmod +x "$shim/$1"; }
restore_tools() { cp "$tmp/docker.ok" "$shim/docker"; cp "$tmp/crontab.ok" "$shim/crontab"; rm -f "$shim/python3" "$shim/find"; }
failing docker 'echo "Cannot connect to the Docker daemon" >&2; exit 1'; prfx; one 1; keeps "docker ps fails" "cannot tell: docker"
failing docker 'case $1 in ps) echo c0ffee ;; *) exit 1 ;; esac'; prfx; one 1; keeps "docker inspect fails" "cannot tell: docker"
failing docker 'case $1 in ps) echo c0ffee ;; *) echo not-json ;; esac'; prfx; one 1; keeps "docker answers junk" "cannot tell: docker"
restore_tools
failing crontab 'echo "cannot open the spool" >&2; exit 1'; prfx; one 1; keeps "crontab fails" "cannot tell: crontab"
failing crontab 'echo "no crontab for someone" >&2; exit 1'; prfx; one 1; land 1
t "pr an empty crontab is not a failure" has "REMOVABLE $W $B pr=1"
restore_tools
failing python3 'exit 1'; prfx; one 1; keeps "the probe fails" "cannot tell: the link and process check failed"
failing python3 'exit 0'; prfx; one 1; keeps "the probe ends without saying safe" "cannot tell: the link and process check did not finish"
restore_tools
failing find 'case "$*" in *"-name .git -prune -print0"*) exit 1 ;; esac; exec /usr/bin/find "$@"'; prfx; one 1; keeps "find fails" "cannot read an ignored directory"
restore_tools
if ! isroot; then
  prfx; one 1; mkdir -p "$HOME/.claude-personal"; chmod 000 "$HOME/.claude-personal"; keeps "unreadable ~/.claude-personal" "unknown: cannot read $HOME/.claude-personal\$"; chmod 700 "$HOME/.claude-personal"
  prfx; one 1; mkdir -p "$HOME/.omp/x"; chmod 000 "$HOME/.omp/x"; keeps "unreadable folder in a scanned root" "unknown: cannot read $HOME/.omp/x\$"; chmod 700 "$HOME/.omp/x"
fi
# every git call the decision rests on: a failure keeps worktree and branch
for pat in " stash list " " ls-files -v " " ls-files -s " " log --format=%H" " log --format=%s refs/remotes" " rev-parse --absolute-git-dir " \
           " rev-parse --git-common-dir " " rev-parse --show-toplevel " " symbolic-ref -q refs/heads/" " symbolic-ref -q refs/remotes/origin/HEAD " \
           " config -z --path " " merge-base --is-ancestor " " fetch " " rev-parse --verify -q refs/heads/" " status --porcelain"; do
  prfx; one 1; printf 'case " $* " in *%q*) exit 128 ;; esac\n' "$pat" >"$ghd/race"; land 1 --apply
  t "pr git${pat% }fails: worktree and branch stay" intact
done
# and every git call behind the primary update: a failure leaves the primary where it was
for pat in " ls-tree " " diff --name-only " " rev-parse --is-bare-repository " " symbolic-ref -q --short HEAD " " status --porcelain=v1 -z --no-renames " " merge --ff-only "; do
  prfx; one 1; main0="$(G rev-parse main)"; printf 'case " $* " in *%q*) exit 128 ;; esac\n' "$pat" >"$ghd/race"; land 1 --apply
  t "pr git${pat% }fails: primary not moved and said" bash -c '[ "$(git -C "$1" rev-parse main)" = "$2" ] && grep -q "^primary: NOT UPDATED" <<<"$3"' _ "$REPO" "$main0" "$out"
done
# a process of this user that cannot be inspected
if ! isroot; then
  hidden() { python3 -c 'import ctypes,sys,time
c=ctypes.CDLL(None); c.prctl(15,sys.argv[1].encode(),0,0,0); c.prctl(4,0,0,0,0); open(sys.argv[2],"w").close(); time.sleep(60)' "$1" "$tmp/ready" & hpid=$!
    for _ in $(seq 50); do [ -e "$tmp/ready" ] && break; sleep 0.1; done; rm -f "$tmp/ready"; }
  prfx; one 1; hidden mystery; keeps "own process that cannot be inspected" "cannot tell: process $hpid \(mystery\)"; kill "$hpid"; wait "$hpid" 2>/dev/null
  prfx; one 1; hidden ssh-agent; keeps "a process only named ssh-agent" "cannot tell: process $hpid \(ssh-agent\)"; kill "$hpid"; wait "$hpid" 2>/dev/null
  export WT_REAP_CGROUPS="$tmp/cgroups"; mkdir -p "$WT_REAP_CGROUPS"; u="/user.slice/user-$(id -u).slice/user@$(id -u).service"
  unit() { printf '0::%s\n' "$1" >"$WT_REAP_CGROUPS/$hpid"; }
  prfx; one 1; hidden ssh-agent; unit "$u/app.slice/ssh-agent.service"; land 1
  t "pr ssh-agent in its own unit does not block" has "REMOVABLE $W $B pr=1"
  t "pr ...and is counted in the report" hasre '^unknown: [0-9]+ session daemons or container processes of this user were not inspected'
  kill "$hpid"; wait "$hpid" 2>/dev/null
  prfx; one 1; hidden mystery; unit "/system.slice/docker-0123456789abcdef.scope"; land 1
  t "pr a container process does not block" has "REMOVABLE $W $B pr=1"; kill "$hpid"; wait "$hpid" 2>/dev/null
  prfx; one 1; hidden ssh-agent; unit "$u/app.slice/editor.service"; keeps "ssh-agent name in another unit" "cannot tell: process $hpid"; kill "$hpid"; wait "$hpid" 2>/dev/null
  prfx; one 1; hidden sshd-session; unit "$u/app.slice/x.scope"; keeps "sshd name without a root sshd parent" "cannot tell: process $hpid"; kill "$hpid"; wait "$hpid" 2>/dev/null
  rm -f "$WT_REAP_CGROUPS"/*; unset WT_REAP_CGROUPS
fi

# --- nothing destructive is printed -------------------------------------------------------------------------
prfx; git init -q "$fx/sub"; echo s >"$fx/sub/s"; git -C "$fx/sub" add s; git -C "$fx/sub" commit -q -m s
git -C "$srv" submodule --quiet add "$fx/sub" sm 2>/dev/null; git -C "$srv" commit -q -m sm; git -C "$srv" push -q; G pull -q; G submodule --quiet update --init 2>/dev/null
echo 'sm/.env' >>"$REPO/.git/info/exclude"; echo SUBSECRET >"$REPO/sm/.env"; one 1
git -C "$srv" pull -q; git -C "$srv" rm -qf sm; rm -rf "$srv/sm"; mkdir "$srv/sm"; echo other >"$srv/sm/.env"; git -C "$srv" add -f sm/.env; git -C "$srv" commit -q -m flat; git -C "$srv" push -q
land 1 --apply
t "pr submodule replaced by a folder: named as an overlap, nothing to run" bash -c 'grep -q "overlapping files: sm" <<<"$1" && ! grep -q "^run yourself" <<<"$1"' _ "$out"
t "pr submodule replaced by a folder: the file inside survives" test "$(cat "$REPO/sm/.env")" = SUBSECRET

# --- repositories and worktrees in places treated as disposable (both modes) -------------------------------
ownrepo() { git init -q "$1"; echo u >"$1/u"; git -C "$1" add u; git -C "$1" commit -q -m u; }
prfx; one 1; mkdir -p "$W/node_modules"; ownrepo "$W/node_modules/lib"; keeps "repository in node_modules" "nested repository in ignored path"
prfx; one 1; mkdir -p "$W/node_modules"; G worktree add -q -b other "$W/node_modules/other" main; echo d >"$W/node_modules/other/dirty"
keeps "linked worktree in node_modules" "nested repository in ignored path"
prfx; one 1; mkdir -p "$W/node_modules"; G worktree add -q -b other "$W/node_modules/other" main; rm "$W/node_modules/other/.git"
keeps "listed worktree in node_modules without .git" "another worktree is inside it"
prfx; one 1; mkdir -p "$W/node_modules"; git init -q --bare "$W/node_modules/bare.git"; keeps "bare repository in node_modules" "nested repository in ignored path"
prfx; one 1; mkdir -p "$W/__pycache__/a/b/c/d/e/f/g"; ownrepo "$W/__pycache__/a/b/c/d/e/f/g/r"; keeps "repository deep in a cache" "nested repository in ignored path"
prfx; mkwt w1 feat-1; W="$WTS/w1"; B=feat-1; mkdir "$W/vendor"; echo v >"$W/vendor/v"; git -C "$W" add vendor; git -C "$W" commit -q -m v; git -C "$W" push -q; mergepr 1 feat-1; git init -q "$W/vendor"
keeps "repository inside a tracked folder" "nested repository inside it: vendor"

# the program says when it is up: a check made before that would judge nothing
nap="import time; open('$tmp/up','w').close(); time.sleep(60)"
up() { for _ in $(seq 200); do [ -e "$tmp/up" ] && return; sleep 0.1; done; t "pr the program started within 20 s" false; }
# --- in use under another path ------------------------------------------------------------------------------
# mounted SOURCE: a container named web mounts SOURCE
mounted() { failing docker "case \$1 in ps) echo c0ffee ;; *) echo '[{\"Name\":\"/web\",\"Mounts\":[{\"Source\":\"$1\"}]}]' ;; esac"; }
prfx; one 1; mounted "$fx"; keeps "a container mounting a parent" "docker container web mounts a folder that holds it"
prfx; one 1; mounted /; keeps "a container mounting /" "docker container web mounts a folder that holds it"
prfx; one 1; mounted "$WTS/w1x"; land 1
t "pr a container mounting a neighbour is not a hit" has "REMOVABLE $W $B pr=1"
restore_tools
if bwrap --dev-bind / / true 2>/dev/null; then
  # the sandboxed shell says when it is where the test wants it
  elsewhere() { rm -f "$tmp/up"; bwrap --die-with-parent --dev-bind / / --tmpfs /mnt --bind "$fx" /mnt "$@" & spid=$!; up; }
  prfx; one 1; elsewhere --chdir /mnt/wts/w1 sh -c ': >"$0"; exec sleep 60' "$tmp/up"; keeps "sandbox working in it under another path" "in use by process [0-9]+"; kill "$spid"; wait "$spid" 2>/dev/null
  prfx; one 1; elsewhere --chdir / sh -c 'exec </mnt/wts/w1/w1.txt; : >"$0"; exec sleep 60' "$tmp/up"; keeps "sandbox holding a file open under another path" "in use by process [0-9]+"; kill "$spid"; wait "$spid" 2>/dev/null
else
  echo "skip - pr sandbox cases: bwrap cannot run here"
fi

# --- a program hard-linked from a shared package store ---------------------------------------------------------
# linked: the same program, by hard link, in a store, in the worktree and in another project
linked() {
  prfx; one 1; O="$tmp/other/node_modules/.bin"; rm -rf "$tmp/other" "$tmp/store"; mkdir -p "$tmp/store" "$O" "$W/node_modules/.bin"
  cp "$(python3 -c 'import os,sys;print(os.path.realpath(sys.executable))')" "$tmp/store/tool"; ln "$tmp/store/tool" "$O/tool"; ln "$tmp/store/tool" "$W/node_modules/.bin/tool"
}
running() { rm -f "$tmp/up"; "$@" & spid=$!; up; }
stop() { kill "$spid" 2>/dev/null; wait "$spid" 2>/dev/null; }
linked; running "$O/tool" -c "$nap"; land 1
t "pr another project running the same store program does not block" has "REMOVABLE $W $B pr=1"; stop
linked; exec 7<"$O/tool"; running sh -c ': >"$0"; exec sleep 60' "$tmp/up"; exec 7<&-; land 1
t "pr another project holding the same store file open does not block" has "REMOVABLE $W $B pr=1"; stop
linked; running "$W/node_modules/.bin/tool" -c "$nap"; keeps "the shared program run from the worktree" "in use by process $spid"; stop
linked; running "$O/tool" -c "$nap"; rm "$O/tool"; keeps "the process's name for the shared file is gone" "in use by process $spid"; stop
if bwrap --dev-bind / / --unshare-pid --proc /proc true 2>/dev/null; then
  linked; running bwrap --die-with-parent --dev-bind / / --tmpfs /mnt --bind "$fx" /mnt --chdir / /mnt/wts/w1/node_modules/.bin/tool -c "$nap"
  keeps "the shared program run in a sandbox under another path" "in use by process [0-9]+"; stop
  linked; ln -sfn "$W/node_modules/.bin" "$tmp/source"   # the sandbox's own arguments must not name the worktree
  running bwrap --die-with-parent --dev-bind / / --bind "$tmp/source" "$O" --chdir / "$O/tool" -c "$nap"
  keeps "a sandbox that puts the worktree's folder over the other project's" "in use by process [0-9]+"; stop
  # the tool and the process in one mount namespace, as with a bind mount on the host
  # the source is named through a link: bwrap stays visible to the check, and its arguments must not name the worktree
  bound() { # TARGET SOURCE PROGRAM
    ln -sfn "$2" "$tmp/source"; rm -f "$tmp/up"
    out="$(cd "$WR_CWD" && bwrap --die-with-parent --dev-bind / / --bind "$tmp/source" "$1" --unshare-pid --proc /proc \
      env WT_REAP_PROC_UNDER= PATH="$shim:$PATH" WT_REAP_TEST=1 WT_REAP_GH_PATH="$fakebin" bash -c '"$1" -c "$2" </dev/null >/dev/null 2>&1 & for _ in $(seq 200); do [ -e "$0" ] && break; sleep 0.1; done; shift 2; bash "$@"; kill %1' \
      "$tmp/up" "$3" "$nap" "$script" --repo "$REPO" --pr 1 2>"$tmp/err")"
  }
  linked; mkdir -p "$fx/alias"; bound "$fx/alias" "$W/node_modules" "$fx/alias/.bin/tool"
  t "pr the shared program run through a bind mount of a worktree folder: KEEP" hasre "^KEEP $W $B in use by process"
  linked; bound "$O/tool" "$W/node_modules/.bin/tool" "$O/tool"
  t "pr the shared program run through a bind mount of the file itself: KEEP" hasre "^KEEP $W $B in use by process"
  linked; bound "$tmp/other" "$tmp/other" "$O/tool"
  t "pr ...and in that same namespace another project's own copy does not block" has "REMOVABLE $W $B pr=1"
else
  echo "skip - pr store cases in a sandbox: bwrap cannot run here"
fi

# --- the environment cannot weaken a check ---------------------------------------------------------------------
inputs="WT_REAP_TEST WT_REAP_GH_PATH WT_REAP_RECENT_SECONDS WT_REAP_CGROUPS WT_REAP_PROC_UNDER WT_REAP_ACCOUNT_HOME WT_REAP_DOCKER_SOCKETS"
# run ENV... -- ARGS: the script with only these test inputs, on top of the shims
run() {
  local e=() v clear=()
  while [ "$1" != -- ]; do e+=("$1"); shift; done; shift
  for v in $inputs; do clear+=(-u "$v"); done
  out="$(cd "$cwd0" && env "${clear[@]}" PATH="$shim:$PATH" "${e[@]}" bash "$script" "$@" 2>"$tmp/err")"; rc=$?; err="$(cat "$tmp/err")"
}
refused() { t "$1: exit 2, said, nothing removed" bash -c '[ "$1" = 2 ] && grep -q -- "$3" <<<"$2"' _ "$rc" "$err" "$2"; t "$1: intact" intact; }
fixture=(WT_REAP_TEST=1 WT_REAP_GH_PATH="$fakebin" WT_REAP_RECENT_SECONDS=0 WT_REAP_PROC_UNDER=$$)
prfx; one 1
for v in WT_REAP_GH_PATH WT_REAP_RECENT_SECONDS WT_REAP_CGROUPS WT_REAP_PROC_UNDER WT_REAP_ACCOUNT_HOME WT_REAP_DOCKER_SOCKETS; do
  run "$v=1" -- --repo "$REPO" --pr 1 --apply; refused "real run with $v" "$v is set"
  run "$v=" -- --repo "$REPO" --apply; refused "real default run with an empty $v" "$v is set"
done
run WT_REAP_TEST=0 -- --repo "$REPO" --pr 1 --apply; refused "WT_REAP_TEST not 1" "refusing"
run WT_REAP_TEST=1 -- --repo "$REPO" --pr 1 --apply; refused "test mode without a gh path" "refusing"
sysgh="$(PATH=/usr/local/bin:/usr/bin:/bin command -v gh)"; mkdir -p "$tmp/linkgh"; ln -sfn "$sysgh" "$tmp/linkgh/gh"
run WT_REAP_TEST=1 WT_REAP_GH_PATH="$(dirname "$sysgh")" -- --repo "$REPO" --pr 1 --apply; refused "test mode with the system gh" "system gh"
run WT_REAP_TEST=1 WT_REAP_GH_PATH="$tmp/linkgh" -- --repo "$REPO" --pr 1 --apply; refused "test mode with a link to the system gh" "system gh"
for url in https://github.com/o/r.git git@github.com:o/r.git ssh://git@github.com/o/r.git ext::sh remote.git; do
  prfx; one 1; G remote set-url origin "$url"; run "${fixture[@]}" -- --repo "$REPO" --pr 1 --apply; refused "test mode, origin $url" "not a local path"
done
prfx; one 1; G remote set-url --push origin https://github.com/o/r.git; run "${fixture[@]}" -- --repo "$REPO" --pr 1 --apply; refused "test mode, a remote push URL" "not a local path"
prfx; one 1; G remote add up https://github.com/o/r.git; run "${fixture[@]}" -- --repo "$REPO" --apply; refused "test mode, a second remote" "not a local path"
prfx; one 1; G config url.https://github.com/.insteadOf "$fx/"; run "${fixture[@]}" -- --repo "$REPO" --pr 1 --apply; refused "test mode, insteadOf to GitHub" "not a local path"
prfx; one 1; G config url.https://github.com/.pushInsteadOf "$fx/"; run "${fixture[@]}" -- --repo "$REPO" --pr 1 --apply; refused "test mode, pushInsteadOf to GitHub" "not a local path"
prfx; one 1; G remote set-url origin "file://$REMOTE"; run "${fixture[@]}" -- --repo "$REPO" --pr 1
t "test mode accepts a file:// remote" has "REMOVABLE $W $B pr=1"

# variables an ordinary or agent shell may hold
modeonly() { prfx; one 1; chmod +x "$W/w1.txt"; }
modeonly; keeps "a mode change" "uncommitted changes"
modeonly; export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.fileMode GIT_CONFIG_VALUE_0=false; keeps "GIT_CONFIG_COUNT hiding a mode change" "uncommitted changes"; unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0
modeonly; export GIT_CONFIG_PARAMETERS="'core.filemode'='false'"; keeps "GIT_CONFIG_PARAMETERS hiding a mode change" "uncommitted changes"; unset GIT_CONFIG_PARAMETERS
prfx; one 1; echo more >>"$W/w1.txt"
git() { case " $* " in *" status "*) return 0 ;; *) command git "$@" ;; esac; }; export -f git
land 1 --apply; unset -f git
t "an exported shell function cannot stand in for git" has "KEEP $W $B uncommitted changes"
held() { prfx; one 1; G worktree remove "$W"; G worktree add -q --detach "$WTS/other" main; gd="$(git -C "$WTS/other" rev-parse --absolute-git-dir)"; mkdir "$gd/rebase-merge"; echo "refs/heads/$B" >"$gd/rebase-merge/head-name"; }
held; run "${fixture[@]}" SHELLOPTS=noglob -- --repo "$REPO" --pr 1 --apply
t "an exported noglob does not hide a rebase" bash -c 'grep -q "being rebased" <<<"$1"' _ "$out"; t "...and the branch stays" branch_exists "$B"

# a short PATH does not make a tool look uninstalled in a real run (a dirty worktree needs no gh)
prfx; one 1; echo more >>"$W/w1.txt"; mkdir -p "$tmp/bare"; ln -sfn "$(command -v bash)" "$tmp/bare/bash"
run PATH="$tmp/bare" -- --repo "$REPO"
t "the system folders are searched even when PATH omits them" has "KEEP $W $B uncommitted changes"

# settings found through the account's home and the XDG folders, not only HOME
unitfile() { mkdir -p "$1"; printf 'ExecStart=%s/x\n' "$W" >"$1/a.service"; }
prfx; one 1; mkdir -p "$fx/acct"; echo "source $W/x" >"$fx/acct/.zshrc"; export WT_REAP_ACCOUNT_HOME="$fx/acct"
keeps "a startup file in the account's home when HOME is elsewhere" "named in $fx/acct/.zshrc"; unset WT_REAP_ACCOUNT_HOME
prfx; one 1; unitfile "$fx/xdgc/systemd/user"; XDG_CONFIG_HOME="$fx/xdgc" keeps "a unit under XDG_CONFIG_HOME" "named in $fx/xdgc/"
prfx; one 1; unitfile "$fx/xdgd/systemd/user"; XDG_DATA_HOME="$fx/xdgd" keeps "a unit under XDG_DATA_HOME" "named in $fx/xdgd/"

# docker pointed elsewhere: the local sockets are still asked
prfx; one 1; : >"$fx/sock"; export WT_REAP_DOCKER_SOCKETS="$fx/sock"
failing docker "case \"\$*\" in *'unix://$fx/sock ps'*) echo c0ffee ;; *'unix://$fx/sock inspect'*) [ -z \"\${DOCKER_HOST:-}\" ] && echo '[{\"Name\":\"/local\",\"Mounts\":[{\"Source\":\"$W\"}]}]' ;; esac"
DOCKER_HOST=tcp://elsewhere:2375 keeps "DOCKER_HOST pointing elsewhere" "docker container local"
restore_tools; unset WT_REAP_DOCKER_SOCKETS

# a branch switched to in the instant of the update is not reported as an update of the base
prfx; one 1; main0="$(G rev-parse main)"; cat >"$ghd/race" <<R
case "\$*" in *" merge --ff-only "*) /usr/bin/git -C "$REPO" switch -qc mywork ;; esac
R
land 1 --apply; rm -f "$ghd/race"
t "pr branch switched during the update: the base did not move" test "$(G rev-parse main)" = "$main0"
t "pr branch switched during the update: not reported as updated" bash -c 'grep -q "^primary: NOT UPDATED: .*changed branch during the update" <<<"$1" && ! grep -q "^primary: main updated" <<<"$1"' _ "$out"

# --- settings that write a non-ASCII path with escapes -------------------------------------------------------
accented() { prfx; mkwt "é" feat-1; mergepr 1 feat-1; W="$WTS/é"; B=feat-1; }
accented; printf '{"mcpServers":{"a":{"command":"%s/srv"}}}' "$W" >"$HOME/.claude.json"; keeps "non-ASCII path in .claude.json" "named in $HOME/.claude.json"; rm -f "$HOME/.claude.json"
accented; mkdir -p "$HOME/.omp/agent"; printf '{"command":"%s/srv"}\n' "${W//é/\\u00e9}" >"$HOME/.omp/agent/mcp.json"; keeps "escaped non-ASCII path in mcp.json" "named in .*mcp\.json"
accented; mkdir -p "$HOME/.omp/agent"; printf '{"command":"%s\\/srv"}\n' "${W//\//\\/}" >"$HOME/.omp/agent/mcp.json"; keeps "escaped slashes in mcp.json" "named in .*mcp\.json"

# --- default mode: what hides in node_modules ----------------------------------------------------------------
cp "$fakebin/gh" "$tmp/gh.pr"; cp "$tmp/gh.default" "$fakebin/gh"
dm() { prfx; one 1; ghset feat-1 1; mkdir -p "$W/node_modules"; }
kept_nested() { t "default mode: $1: KEEP" has "KEEP $W $B nested repository in ignored path"; t "default mode: $1: survives" test -e "$2"; }
dm; ownrepo "$W/node_modules/lib"; git -C "$W/node_modules/lib" commit -q --allow-empty -m unpushed; wr --repo "$REPO" --apply
kept_nested "an unpushed repository in node_modules" "$W/node_modules/lib/.git"
dm; G worktree add -q -b other "$W/node_modules/other" main; echo d >"$W/node_modules/other/dirty"; ghnone other; wr --repo "$REPO" --apply
kept_nested "a dirty linked worktree in node_modules" "$W/node_modules/other/dirty"
dm; git init -q --bare "$W/node_modules/b"; wr --repo "$REPO" --apply --include-ignored
kept_nested "a bare repository in node_modules, --include-ignored" "$W/node_modules/b/objects"
dm; mkdir -p "$W/node_modules/x"; echo 1 >"$W/node_modules/x/i.js"; wr --repo "$REPO" --apply
t "default mode: a plain node_modules is still removed" test ! -e "$W"
cp "$tmp/gh.pr" "$fakebin/gh"

# --- the last look comes after the slow check --------------------------------------------------------------
# during WHAT: run WHAT while the probe of the re-check is running (its docker call)
during() { rm -f "$ghd/dn"; cat >"$shim/docker" <<SH
#!/usr/bin/env bash
if [ "\$1" = ps ]; then n=\$(( \$(cat "$ghd/dn" 2>/dev/null || echo 0) + 1 )); echo \$n >"$ghd/dn"; [ \$n -ne 2 ] || { $1; }; fi
exit 0
SH
chmod +x "$shim/docker"; }
late() { prfx; one 1; during "$2"; land 1 --apply; t "pr $1 arriving during the check: SKIPPED" hasre "^SKIPPED .*$3"; t "pr $1 arriving during the check: intact" intact; restore_tools; }
export WT_REAP_RECENT_SECONDS=600
aged() { echo KEY=1 >"$fx/secret"; touch -d '2 days ago' "$fx/secret"; }
prfx; one 1; aged; find "$W" -exec touch -h -d '2 days ago' {} +; during "mv '$fx/secret' '$W/.env'"; land 1 --apply
t "pr an old .env moved in during the check: SKIPPED" hasre '^SKIPPED .*\.env'
t "pr an old .env moved in during the check: it survives" test -f "$W/.env"
restore_tools; export WT_REAP_RECENT_SECONDS=0
late "a repository" "git init -q '$WTS/w1/node_modules/r'" "nested repository"
late "a lock" "git -C '$REPO' worktree lock '$WTS/w1'" "locked"
late "a hidden-edit flag" "git -C '$WTS/w1' update-index --assume-unchanged w1.txt; echo x >>'$WTS/w1/w1.txt'" "index flags"
late "a stash" "echo z >>'$WTS/w1/w1.txt'; git -C '$WTS/w1' stash push -q" "stash entry"

# --- live config anywhere it can live -----------------------------------------------------------------------
cfg() { prfx; one 1; mkdir -p "$(dirname "$HOME/$1")"; printf '%s\n' "${2//@W@/$W}" >"$HOME/$1"; keeps "config $1" "named in $HOME/$1\$"; rm -f "$HOME/$1"; }
cfg .omp/agent/extensions/foo/index.ts 'export * from "@W@/x"'
cfg .omp/agent/extensions/foo.js 'require("@W@/x")'
cfg .claude/hooks/h.py 'P="@W@/x"'
cfg .claude/CLAUDE.md '@@W@/rules.md'
cfg .hermes/scripts/job.py 'P="@W@/x"'
cfg .hermes/plugins/p/__init__.py 'P="@W@/x"'
cfg .codex/hooks/x.py 'P="@W@/x"'
cfg .config/git/config 'path = @W@/gitconfig'
cfg .config/zsh/.zshrc 'source @W@/x.zsh'
cfg .config/fish/config.fish 'source @W@/x'
cfg .bash_aliases 'alias x=@W@/x'
cfg .zlogin 'source @W@/x'
cfg .zsh_aliases 'source @W@/x'
cfg .local/share/systemd/user/a.service 'ExecStart=@W@/x'
prfx; one 1; ln -s "$W/w1.txt" "$REPO/.git/hooks/pre-commit"; keeps "a hook of the primary linked into it" "live link: .*hooks/pre-commit"
prfx; one 1; printf '#!/bin/sh\n%s/run\n' "$W" >"$REPO/.git/hooks/pre-push"; keeps "a hook of the primary naming it" "named in .*hooks/pre-push"
prfx; one 1; G config alias.x "!$W/x"; keeps "the primary's git config naming it" "named in .*\.git/config"
# large files are read, and one too large to read keeps
prfx; one 1; mkdir -p "$HOME/.codex"; { head -c 1100000 /dev/zero | tr '\0' '#'; printf '\nx="%s"\n' "$W"; } >"$HOME/.codex/config.toml"
keeps "codex config over 1 MiB" "named in .*config\.toml"
prfx; one 1; jq -n --arg c "$W/srv" '{h: ("x" * 1100000), mcpServers: {a: {command: $c}}}' >"$HOME/.claude.json"
keeps ".claude.json over 1 MiB with a server in it" "named in .*\.claude\.json"; rm -f "$HOME/.claude.json"
prfx; one 1; mkdir -p "$HOME/.codex"; head -c 68000000 /dev/zero | tr '\0' '#' >"$HOME/.codex/huge.toml"
keeps "a config too large to read" "too large to read: .*huge\.toml"; rm -f "$HOME/.codex/huge.toml"
# a symlinked HOME: ~ still means this worktree
prfx; mkdir -p "$HOME/wt"; G worktree add -q -b feat-1 "$HOME/wt/w1" main; W="$HOME/wt/w1"; B=feat-1; echo a >"$W/a"; git -C "$W" add a; git -C "$W" commit -q -m a; G push -q origin feat-1; mergepr 1 feat-1
echo 'source ~/wt/w1/x' >"$HOME/.zshrc"; ln -sfn "$HOME" "$fx/homelink"; realhome="$HOME"; HOME="$fx/homelink"; land 1 --apply; HOME="$realhome"
t "pr symlinked HOME: ~ form in a startup file is a hit" hasre '^KEEP .*named in .*\.zshrc'
t "pr symlinked HOME: intact" intact
prfx; one 1; (cd / && exec python3 -c 'import time; time.sleep(60)' "--config=$W/c") & spid=$!; sleep 0.3
keeps "process with --config=<worktree>/c" "in use by process $spid"; kill "$spid"; wait "$spid" 2>/dev/null

# --- branches ------------------------------------------------------------------------------------------------
prfx; one 1; G worktree remove "$W"; G branch -q -m feat-1 real; G symbolic-ref refs/heads/feat-1 refs/heads/real; land 1 --apply
t "pr a symbolic branch is refused" hasre "^KEEP - $B .*symbolic ref"
t "pr a symbolic branch: the branch it points at survives" branch_exists real
prfx; one 1; G worktree remove "$W"; G branch -q -m feat-1 real; G symbolic-ref refs/heads/feat-1 refs/heads/real; G worktree add -q "$WTS/real" real; land 1 --apply
t "pr a symbolic branch onto a checked-out branch: that branch survives" branch_exists real
for name in stage stg prod release release-1.0 releases/1 Main DEV qa next gh-pages integration testing; do
  prfx; mkwt w1 "$name"; mergepr 1 "$name"; W="$WTS/w1"; B="$name"
  keeps "$name as head" "long-lived branch|default branch"
done
prfx; one 1; G remote set-head origin -d; keeps "origin/HEAD unset" "origin/HEAD is not set"
L="a very long subject line that goes well beyond the seventy-two characters GitHub shows in a headline"
prfx; mkwt w1 feat-1; git -C "$WTS/w1" commit -q --amend -m "$L"; echo 2 >"$WTS/w1/2"; git -C "$WTS/w1" add 2; git -C "$WTS/w1" commit -q -m second; git -C "$WTS/w1" push -qf
W="$WTS/w1"; B=feat-1; mergepr 1 feat-1 rebase
jq --arg h "${L:0:69}…" '.commits=[{oid:"1111111111111111111111111111111111111111",messageHeadline:$h},.commits[0]]' "$ghd/pr.1.json" >"$ghd/x" && mv "$ghd/x" "$ghd/pr.1.json"
git -C "$srv" revert --no-edit HEAD~1 >/dev/null; git -C "$srv" push -q
keeps "reverted commit with a shortened headline" "reverted on origin/main"

# --- report mode touches nothing of the user's ---------------------------------------------------------------
prfx; one 1; G tag localtag; G push -q origin main:refs/heads/theirs; G fetch -q; git -C "$REMOTE" update-ref -d refs/heads/theirs
G config fetch.pruneTags true; G config fetch.prune true; land 1
t "pr report mode keeps local tags under fetch.pruneTags" test "$(G tag)" = localtag
t "pr report mode prunes no tracking ref" G show-ref --verify -q refs/remotes/origin/theirs
t "pr report mode still refreshes the base" test "$(G rev-parse origin/main)" = "$(git -C "$srv" rev-parse HEAD)"
t "pr report mode does not call a branch it would delete left over" no hasre '^left: local branch'
prfx; one 1; wr --repo "$W" --pr 1 --apply
t "pr --repo pointing at the PR's own worktree still finishes" gone

unset WT_REAP_RECENT_SECONDS

echo
echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
