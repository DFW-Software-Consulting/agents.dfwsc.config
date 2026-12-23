#!/usr/bin/env bash
# Tests for run-checks.sh, _run_checks.py and _checks_stamp.py.
# Builds throwaway repos under a temp dir with a temporary HOME. Needs no npm,
# network or toolchain: real runs use .claude/git-checks files of plain shell
# commands; package.json detection is tested by calling the library directly.
# Usage: local-hooks/tests/run-checks-tests.sh   (set TMPDIR to pick the temp location)
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
hooks="$(cd "$here/.." && pwd)"
export HOME; HOME="$(mktemp -d)"
trap 'rm -rf "$HOME"' EXIT
export GIT_CONFIG_GLOBAL="$HOME/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --global user.name t; git config --global user.email t@example.invalid
git config --global init.defaultBranch main
unset CLAUDE_CHECKS_TIMEOUT CLAUDE_CHECKS_REUSE CLAUDE_CHECKS_ENGINE CLAUDE_CHECKS_REUSE_TIMEOUT CLAUDE_CONFIG_DIR
rc_script="$hooks/run-checks.sh"

pass=0; fail=0
ok()  { pass=$((pass + 1)); echo "ok   - $1"; }
bad() { fail=$((fail + 1)); echo "FAIL - $1${2:+ ($2)}"; }
eq()  { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected [$3], got [$2]"; fi; }

T="$(mktemp -d "$HOME/t.XXXXXX")"
lib() { python3 -I -B -c "
import sys,json; sys.path.insert(0,'$hooks'); import _checks_stamp as c
$1"; }
detect() { lib "print(json.dumps(c.detect_commands('$1', $2)))"; }

# mkrepo NAME [CHECKS]  (committed repo; CHECKS becomes .claude/git-checks)
mkrepo() {
  local d="$T/$1"; git init -q "$d"; echo a > "$d/a.txt"
  if [ -n "${2:-}" ]; then mkdir -p "$d/.claude"; printf '%s\n' "$2" > "$d/.claude/git-checks"; fi
  git -C "$d" add -A; git -C "$d" commit -qm init; echo "$d"
}
run() { bash "$rc_script" "$@" 2>/dev/null; }

# --- detection ---
d="$T/det1"; mkdir -p "$d/.claude"; printf '# c\n\n  echo one  \n#x\necho two\n' > "$d/.claude/git-checks"
echo '{"scripts":{"lint":"x"}}' > "$d/package.json"
eq "explicit file wins, comments/blanks ignored" "$(detect "$d" False)" '["echo one", "echo two"]'
d="$T/det2"; mkdir "$d"; echo '{"scripts":{"test":"jest","lint":"l","typecheck":"t","build":"b"}}' > "$d/package.json"
eq "package.json typecheck, lint, test in order" "$(detect "$d" False)" '["npm run typecheck", "npm run lint", "npm run test"]'
eq "build only with flag" "$(detect "$d" True)" '["npm run typecheck", "npm run lint", "npm run test", "npm run build"]'
d="$T/det3"; mkdir "$d"; echo '{"scripts":{"type-check":"t"}}' > "$d/package.json"
eq "type-check script detected" "$(detect "$d" False)" '["npm run type-check"]'
d="$T/det4"; mkdir "$d"; echo '{"scripts":{"lint":"l"}}' > "$d/package.json"
eq "lint only" "$(detect "$d" False)" '["npm run lint"]'
d="$T/det5"; mkdir "$d"; echo '{"scripts":{"test":"jest"}}' > "$d/package.json"
eq "test only" "$(detect "$d" False)" '["npm run test"]'
d="$T/det6"; mkdir "$d"; echo '{"scripts":{"test":"echo \"Error: no test specified\" && exit 1"}}' > "$d/package.json"
eq "npm placeholder test skipped" "$(detect "$d" False)" '[]'
for pair in "pnpm-lock.yaml:pnpm" "yarn.lock:yarn" "bun.lockb:bun" "bun.lock:bun" "package-lock.json:npm"; do
  f="${pair%%:*}"; pm="${pair##*:}"; d="$T/pm-$f"; mkdir "$d"
  echo '{"scripts":{"lint":"l"}}' > "$d/package.json"; : > "$d/$f"
  eq "lockfile $f picks $pm" "$(detect "$d" False)" "[\"$pm run lint\"]"
done
d="$T/det7"; mkdir "$d"; eq "no files gives empty list" "$(detect "$d" False)" '[]'
d="$T/det8"; mkdir "$d"; echo 'not json' > "$d/package.json"
eq "invalid package.json is a detection error" "$(detect "$d" False 2>&1 | grep -c DetectionError | sed "s/^[1-9].*/ok/")" ok

# --- passing run ---
r="$(mkrepo pass $'echo build-ok\ntrue')"
head="$(git -C "$r" rev-parse HEAD)"; tree="$(git -C "$r" rev-parse HEAD^{tree})"
out="$(run --dir "$r")"; rc=$?
eq "passing run exits 0" "$rc" 0
eq "passing run status" "$(jq -r .status <<<"$out")" passed
eq "output head" "$(jq -r .head <<<"$out")" "$head"
eq "output tree" "$(jq -r .tree <<<"$out")" "$tree"
sp="$(jq -r .stamp <<<"$out")"
eq "stamp path is in the git dir" "$sp" "$r/.git/claude-checks/$head.json"
eq "stamp status passed" "$(jq -r .status "$sp")" passed
eq "stamp head" "$(jq -r .head "$sp")" "$head"
eq "stamp tree" "$(jq -r .tree "$sp")" "$tree"
eq "stamp version" "$(jq -r .version "$sp")" 1
eq "stamp ts is ISO 8601 UTC" "$(jq -r .ts "$sp" | grep -cE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:]{8}Z$')" 1
eq "stamp detected" "$(jq -c .detected "$sp")" '["echo build-ok","true"]'
eq "stamp results have cmd/exit/seconds" "$(jq -c '[.results[]|keys]|unique' "$sp")" '[["cmd","exit","seconds"]]'
eq "stdout is exactly one JSON object" "$(printf '%s\n' "$out" | wc -l)" 1
eq "result carries the tail" "$(jq -r '.results[0].tail' <<<"$out")" build-ok
eq "stamp not shown as untracked" "$(git -C "$r" status --porcelain | wc -l)" 0
eq "stamp validates for head" "$(lib "
s=c.read_stamp('$sp'); print(c.stamp_valid(s,'$head',c.detect_commands('$r')))")" True

# --- failing run ---
r="$(mkrepo fail $'echo first > ran1\nsh -c "echo boom; exit 3"\necho third > ran3')"
out="$(run --dir "$r")"; rc=$?
eq "failing run exits 1" "$rc" 1
eq "failing run status" "$(jq -r .status <<<"$out")" failed
eq "failing command exit recorded" "$(jq -c '[.results[].exit]' <<<"$out")" '[0,3,0]'
eq "later commands still ran" "$(cat "$r/ran3" 2>/dev/null)" third
eq "stamp status failed" "$(jq -r .status "$(jq -r .stamp <<<"$out")")" failed
eq "failed stamp does not validate" "$(lib "
h='$(git -C "$r" rev-parse HEAD)'; s=c.read_stamp(c.stamp_path('$r/.git',h)); print(c.stamp_valid(s,h,[]))")" False

# --- none detected ---
r="$(mkrepo none)"
out="$(run --dir "$r")"; rc=$?
eq "none detected exits 0" "$rc" 0
eq "none detected status" "$(jq -r .status <<<"$out")" none_detected
eq "none detected stamp written" "$(jq -r .status "$(jq -r .stamp <<<"$out")")" none_detected

# --- dirty / untracked ---
r="$(mkrepo dirty 'true')"; echo change >> "$r/a.txt"
out="$(run --dir "$r")"; rc=$?
eq "dirty tracked file exits 3" "$rc" 3
eq "dirty status" "$(jq -r .status <<<"$out")" dirty
eq "dirty lists the path" "$(jq -r '.dirty[0]' <<<"$out")" a.txt
eq "dirty writes no stamp" "$(ls "$r/.git/claude-checks" 2>/dev/null | wc -l)" 0
r="$(mkrepo untracked 'true')"; echo new > "$r/new.txt"
out="$(run --dir "$r")"; rc=$?
eq "untracked non-ignored file is dirty (exit 3)" "$rc" 3
eq "untracked file listed" "$(jq -r '.dirty[0]' <<<"$out")" new.txt
eq "untracked file: no stamp" "$(ls "$r/.git/claude-checks" 2>/dev/null | wc -l)" 0
r="$(mkrepo ignored 'true')"; echo 'ign.txt' > "$r/.gitignore"; git -C "$r" add -A; git -C "$r" commit -qm ign; echo x > "$r/ign.txt"
run --dir "$r" >/dev/null; eq "untracked ignored file is not dirty" "$?" 0
r="$(mkrepo manydirty 'true')"; for i in $(seq 1 25); do echo x > "$r/f$i"; done
git -C "$r" add -A; git -C "$r" commit -qm more; for i in $(seq 1 25); do echo y >> "$r/f$i"; done
out="$(run --dir "$r")"; eq "dirty paths capped at 20" "$(jq '.dirty|length' <<<"$out")" 20

# --- not a repo / unborn ---
mkdir "$T/plain"; out="$(run --dir "$T/plain")"; rc=$?
eq "not a repo exits 2" "$rc" 2; eq "not a repo prints JSON error" "$(jq -r .status <<<"$out")" error
git init -q "$T/unborn"; out="$(run --dir "$T/unborn")"; rc=$?
eq "unborn repo exits 2" "$rc" 2; eq "unborn prints JSON error" "$(jq -r .status <<<"$out")" error

# --- timeout ---
r="$(mkrepo slow $'sleep 5\ntrue')"
s0=$SECONDS; out="$(CLAUDE_CHECKS_TIMEOUT=1 run --dir "$r")"; rc=$?
eq "timeout recorded as 124" "$(jq -c '[.results[].exit]' <<<"$out")" '[124,0]'
eq "timeout run exits 1" "$rc" 1
[ $((SECONDS - s0)) -lt 5 ] && ok "timeout cut the command short" || bad "timeout cut the command short"

# --- tail ---
r="$(mkrepo tail 'seq 1 100')"
out="$(run --dir "$r")"
eq "tail holds at most 40 lines" "$(jq -r '.results[0].tail' <<<"$out" | wc -l)" 40
eq "tail is the last lines" "$(jq -r '.results[0].tail' <<<"$out" | tail -1)" 100
r="$(mkrepo tailerr 'echo out; echo err >&2')"
out="$(run --dir "$r")"; eq "tail combines stdout and stderr" "$(jq -r '.results[0].tail' <<<"$out" | sort | tr '\n' ' ')" "err out "

# --- stdin, quotes and pipe ---
r="$(mkrepo stdin $'[ -z "$(cat)" ]')"
out="$(run --dir "$r" </dev/zero | head -c 100000)"; eq "command stdin is /dev/null" "$(jq -r .status <<<"$out")" passed
r="$(mkrepo quote $'echo \'a "b" c\' | grep -q \'"b"\' && echo found | tr a-z A-Z')"
out="$(run --dir "$r")"
eq "quotes and pipe run correctly" "$(jq -r '.status+" "+.results[0].tail' <<<"$out")" "passed FOUND"

# --- staleness ---
r="$(mkrepo stale 'true')"; h1="$(git -C "$r" rev-parse HEAD)"
run --dir "$r" >/dev/null
echo b > "$r/b.txt"; git -C "$r" add -A; git -C "$r" commit -qm two; h2="$(git -C "$r" rev-parse HEAD)"
eq "old stamp does not validate for a new head" "$(lib "
s=c.read_stamp(c.stamp_path('$r/.git','$h1')); print(c.stamp_valid(s,'$h2',c.detect_commands('$r')))")" False
eq "no stamp for the new head reads as None" "$(lib "print(c.read_stamp(c.stamp_path('$r/.git','$h2')))")" None
echo 'echo extra' >> "$r/.claude/git-checks"; git -C "$r" commit -qam three
run --dir "$r" >/dev/null; h3="$(git -C "$r" rev-parse HEAD)"
echo 'echo another' >> "$r/.claude/git-checks"
eq "adding a command invalidates an old stamp" "$(lib "
s=c.read_stamp(c.stamp_path('$r/.git','$h3')); print(c.stamp_valid(s,'$h3',c.detect_commands('$r')))")" False
eq "stamp_valid(None) is False" "$(lib "print(c.stamp_valid(None,'x',[]))")" False
eq "stamp_valid wrong head is False" "$(lib "
print(c.stamp_valid({'head':'a','status':'passed','results':[],'detected':[]},'b',[]))")" False
eq "stamp_valid nonzero result is False" "$(lib "
print(c.stamp_valid({'head':'a','status':'passed','results':[{'exit':1}],'detected':[]},'a',[]))")" False
eq "stamp_valid none_detected ok" "$(lib "
print(c.stamp_valid({'head':'a','status':'none_detected','results':[],'detected':[]},'a',[]))")" True

# --- corrupt / missing / wrong version ---
printf '{not json' > "$T/corrupt.json"; echo '{"version":2,"head":"a"}' > "$T/v2.json"
eq "corrupt stamp reads as None" "$(lib "print(c.read_stamp('$T/corrupt.json'))")" None
eq "wrong version reads as None" "$(lib "print(c.read_stamp('$T/v2.json'))")" None
eq "missing stamp reads as None" "$(lib "print(c.read_stamp('$T/nope.json'))")" None

# --- pruning ---
r="$(mkrepo prune 'true')"; cd_dir="$r/.git/claude-checks"; mkdir -p "$cd_dir"
echo '{}' > "$cd_dir/old.json"; echo '{}' > "$cd_dir/new.json"; echo keep > "$cd_dir/notes.txt"; echo keep > "$cd_dir/old.txt"
touch -d '20 days ago' "$cd_dir/old.json" "$cd_dir/old.txt"
mkdir "$cd_dir/sub.json"; touch -d '20 days ago' "$cd_dir/sub.json"
run --dir "$r" >/dev/null
[ ! -e "$cd_dir/old.json" ] && ok "old stamp pruned" || bad "old stamp pruned"
[ -e "$cd_dir/new.json" ] && ok "recent stamp kept" || bad "recent stamp kept"
[ -e "$cd_dir/old.txt" ] && [ -e "$cd_dir/notes.txt" ] && ok "non-json files left alone" || bad "non-json files left alone"
[ -d "$cd_dir/sub.json" ] && ok "directories left alone" || bad "directories left alone"

# --- --dir from another cwd, linked worktree ---
r="$(mkrepo wt 'true')"; git -C "$r" worktree add -q -b feat "$T/wt-linked"
out="$(cd "$T/plain" && run --dir "$r")"; eq "--dir works from another cwd" "$(jq -r .status <<<"$out")" passed
out="$(cd "$r" && run)"; eq "default dir is the cwd" "$(jq -r .status <<<"$out")" passed
out="$(cd "$T/plain" && run --dir "$T/wt-linked")"
wh="$(git -C "$T/wt-linked" rev-parse HEAD)"
eq "linked worktree stamp lands in its own git dir" "$(jq -r .stamp <<<"$out")" "$r/.git/worktrees/wt-linked/claude-checks/$wh.json"
[ -f "$(jq -r .stamp <<<"$out")" ] && ok "linked worktree stamp exists" || bad "linked worktree stamp exists"
out="$(cd "$r/.claude" && run --dir "$r/.claude")"; eq "--dir in a subdirectory resolves the repo root" "$(jq -r .stamp <<<"$out")" "$r/.git/claude-checks/$(git -C "$r" rev-parse HEAD).json"

# --- repository untouched ---
r="$(mkrepo untouched $'echo x > scratch-ignored\ntrue')"
echo scratch-ignored > "$r/.gitignore"; git -C "$r" add -A; git -C "$r" commit -qm ign
snap() { { git -C "$r" rev-parse HEAD; git -C "$r" ls-files -s; git -C "$r" ls-files -z | xargs -0 -I{} sha1sum "$r/{}"; git -C "$r" status --porcelain --untracked-files=no; } | sha1sum; }
b="$(snap)"; run --dir "$r" >/dev/null; eq "HEAD, index and tracked files unchanged" "$(snap)" "$b"

# --- detection errors and opt-out ---
statuscheck() {  # NAME REPO EXPECT_STATUS EXPECT_RC [ENV...]
  local name="$1" repo="$2" st="$3" erc="$4" o rc; shift 4
  o="$(env "$@" bash "$rc_script" --dir "$repo" 2>/dev/null)"; rc=$?
  eq "$name: exit" "$rc" "$erc"
  eq "$name: one JSON object with status $st" "$(printf '%s\n' "$o" | jq -sr 'if length==1 then .[0].status else "multi" end')" "$st"
  eq "$name: stamp count" "$(ls "$repo/.git/claude-checks" 2>/dev/null | wc -l)" "$([ "$st" = error ] || [ "$st" = dirty ] && echo 0 || echo 1)"
}
r="$(mkrepo badutf 'true')"; printf 'true\n\xff\xfe\n' > "$r/.claude/git-checks"; git -C "$r" commit -qam bad
statuscheck "invalid UTF-8 git-checks" "$r" error 2
r="$(mkrepo unread 'true')"
if [ "$(id -u)" != 0 ]; then
  chmod 000 "$r/.claude/git-checks"
  eq "unreadable git-checks is a detection error" "$(detect "$r" False 2>&1 | grep -c DetectionError | sed "s/^[1-9].*/ok/")" ok
  statuscheck "unreadable git-checks (git sees it modified)" "$r" dirty 3
  chmod 644 "$r/.claude/git-checks"
fi
r="$(mkrepo badpkg)"; echo '{oops' > "$r/package.json"; git -C "$r" add -A; git -C "$r" commit -qm p
statuscheck "malformed package.json" "$r" error 2
r="$(mkrepo emptychecks '')"; mkdir -p "$r/.claude"; : > "$r/.claude/git-checks"; git -C "$r" add -A; git -C "$r" commit -qm e
statuscheck "empty git-checks" "$r" error 2
out="$(run --dir "$r")"; eq "empty file message mentions opt out" "$(jq -r .error <<<"$out" | grep -c none)" 1
r="$(mkrepo commentchecks $'# only\n\n# comments')"; statuscheck "comment-only git-checks" "$r" error 2
r="$(mkrepo optout $'# no checks here\nnone')"; statuscheck "git-checks with none" "$r" none_detected 0
eq "none opt-out stamp has no commands" "$(jq -c '.detected' "$r"/.git/claude-checks/*.json)" '[]'

# --- non-regular git-checks ---
r="$(mkrepo gcdir 'true')"; git -C "$r" rm -q .claude/git-checks; mkdir -p "$r/.claude/git-checks"; touch "$r/.claude/git-checks/x"; git -C "$r" add -A; git -C "$r" commit -qm d
statuscheck "git-checks is a directory" "$r" error 2
r="$(mkrepo gcdirpkg)"; echo '{"scripts":{"lint":"true"}}' > "$r/package.json"; mkdir -p "$r/.claude/git-checks"; touch "$r/.claude/git-checks/x"; git -C "$r" add -A; git -C "$r" commit -qm d
statuscheck "git-checks directory beside package.json" "$r" error 2
r="$(mkrepo gclink)"; mkdir -p "$r/.claude"; ln -s nowhere "$r/.claude/git-checks"; git -C "$r" add -A; git -C "$r" commit -qm l
statuscheck "dangling git-checks symlink" "$r" error 2
r="$(mkrepo gclinkpkg)"; echo '{"scripts":{"lint":"true"}}' > "$r/package.json"; mkdir -p "$r/.claude"; ln -s nowhere "$r/.claude/git-checks"; git -C "$r" add -A; git -C "$r" commit -qm l
statuscheck "dangling symlink beside package.json" "$r" error 2

# --- none keyword variants ---
nonerepo() {  # NAME CONTENT(printf format)
  local d; d="$(mkrepo "$1")"; mkdir -p "$d/.claude"; printf "$2" > "$d/.claude/git-checks"; git -C "$d" add -A; git -C "$d" commit -qm n; echo "$d"
}
for v in 'None\n' 'NONE\n' 'none # reason\n' '\xef\xbb\xbfnone\n' '  none  \n' '# c\n\nnone\n'; do
  r="$(nonerepo "nv-$RANDOM" "$v")"; statuscheck "opt-out variant [$v]" "$r" none_detected 0
done
r="$(nonerepo nonemix 'none\ntrue\n')"; statuscheck "none combined with a command" "$r" error 2
out="$(run --dir "$r")"; eq "  message says none cannot be combined" "$(jq -r .error <<<"$out" | grep -c 'cannot be combined')" 1
r="$(nonerepo nonecmd 'nonexistent-tool --check\n')"
out="$(run --dir "$r")"; rc=$?
eq "command starting with none runs as a command" "$(jq -r .status <<<"$out")" failed; eq "  exit 1" "$rc" 1
eq "  tool exit 127" "$(jq -r '.results[0].exit' <<<"$out")" 127

# --- stamp_valid strictness ---
sv() { lib "
ok=lambda **k: dict({'head':'h','tree':'t','status':'passed','detected':['a','b'],'results':[{'cmd':'a','exit':0},{'cmd':'b','exit':0}]},**k)
$1"; }
eq "stamp_valid accepts a correct stamp" "$(sv "print(c.stamp_valid(ok(),'h',['a'],tree='t'))")" True
eq "rejects results shorter than detected" "$(sv "print(c.stamp_valid(ok(results=[{'cmd':'a','exit':0}]),'h',[]))")" False
eq "rejects reordered results" "$(sv "print(c.stamp_valid(ok(results=[{'cmd':'b','exit':0},{'cmd':'a','exit':0}]),'h',[]))")" False
eq "rejects mismatched cmd" "$(sv "print(c.stamp_valid(ok(results=[{'cmd':'a','exit':0},{'cmd':'x','exit':0}]),'h',[]))")" False
for bv in False 0.0 '"0"' None 1; do
  eq "rejects exit $bv" "$(sv "print(c.stamp_valid(ok(results=[{'cmd':'a','exit':0},{'cmd':'b','exit':$bv}]),'h',[]))")" False
done
eq "rejects passed with no commands" "$(sv "print(c.stamp_valid(ok(detected=[],results=[]),'h',[]))")" False
eq "rejects none_detected with commands" "$(sv "print(c.stamp_valid(ok(status='none_detected'),'h',[]))")" False
eq "rejects wrong tree" "$(sv "print(c.stamp_valid(ok(),'h',[],tree='other'))")" False
eq "rejects dirty_after status" "$(sv "print(c.stamp_valid(ok(status='dirty_after'),'h',[]))")" False
eq "rejects non-string detected" "$(sv "print(c.stamp_valid(ok(detected=[1,2]),'h',[]))")" False

# --- tree must stay clean and HEAD must not move ---
r="$(mkrepo da-edit $'echo more >> a.txt')"
out="$(run --dir "$r")"; rc=$?
eq "check editing a tracked file: dirty_after" "$(jq -r .status <<<"$out")" dirty_after; eq "  exit 3" "$rc" 3
eq "  lists the path" "$(jq -r '.dirty[0]' <<<"$out")" a.txt
hh="$(git -C "$r" rev-parse HEAD)"
eq "  stamp exists but does not validate" "$(lib "
s=c.read_stamp(c.stamp_path('$r/.git','$hh')); print(s['status'], c.stamp_valid(s,'$hh',[]))")" "dirty_after False"
r="$(mkrepo da-new 'echo x > newfile')"; out="$(run --dir "$r")"; rc=$?
eq "check creating untracked file: dirty_after" "$(jq -r .status <<<"$out")" dirty_after; eq "  exit 3" "$rc" 3
eq "  lists newfile" "$(jq -r '.dirty[0]' <<<"$out")" newfile
r="$(mkrepo da-commit $'echo y > y.txt && git add y.txt && git commit -qm y')"; hh="$(git -C "$r" rev-parse HEAD)"
out="$(run --dir "$r")"; rc=$?
eq "check making a commit: dirty_after" "$(jq -r .status <<<"$out")" dirty_after; eq "  exit 3" "$rc" 3
eq "  reports old head" "$(jq -r .old_head <<<"$out")" "$hh"
eq "  stamp does not validate" "$(lib "
s=c.read_stamp(c.stamp_path('$r/.git','$hh')); print(c.stamp_valid(s,'$hh',[]))")" False
r="$(mkrepo da-ign 'echo x > out.log')"; echo out.log > "$r/.gitignore"; git -C "$r" add -A; git -C "$r" commit -qm ign
out="$(run --dir "$r")"; eq "check writing only an ignored path passes" "$(jq -r .status <<<"$out")" passed
r="$(mkrepo da-fail $'echo x > junk\nfalse')"; out="$(run --dir "$r")"
eq "failed check that also dirties the tree stays failed" "$(jq -r .status <<<"$out")" failed

# --- rename path in dirty list ---
r="$(mkrepo ren 'true')"; git -C "$r" mv a.txt renamed.txt
out="$(run --dir "$r")"; eq "rename lists the new path only" "$(jq -c .dirty <<<"$out")" '["renamed.txt"]'

# --- background child, large output ---
r="$(mkrepo bg "sleep 30 & echo \$! > $T/bg.pid")"
s0=$SECONDS; out="$(run --dir "$r")"; el=$((SECONDS - s0))
eq "background child: passed" "$(jq -r .status <<<"$out")" passed
[ "$el" -lt 8 ] && ok "background child does not block the run (${el}s)" || bad "background child blocks the run" "${el}s"
pid="$(cat "$T/bg.pid")"; gone=no
for _ in 1 2 3 4 5 6 7 8 9 10; do st="$(ps -o stat= -p "$pid" 2>/dev/null)"; if [ -z "$st" ] || [[ "$st" == Z* ]]; then gone=yes; break; fi; sleep 0.3; done
eq "background child is gone" "$gone" yes
r="$(mkrepo big $'yes some-output-line | head -c 50000000')"
s0=$SECONDS
out="$(python3 -I -B -c "
import resource,subprocess,sys
p=subprocess.run(['bash','$rc_script','--dir','$r'],capture_output=True,text=True)
sys.stdout.write(p.stdout); sys.stderr.write(str(resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss))" 2>"$T/rss")"
el=$((SECONDS - s0)); rss="$(cat "$T/rss")"
eq "50 MB output: passed" "$(jq -r .status <<<"$out")" passed
[ "$el" -lt 30 ] && ok "50 MB output finishes quickly (${el}s)" || bad "50 MB output slow" "${el}s"
[ "$rss" -lt 150000 ] && ok "50 MB output keeps memory flat (${rss} KB max)" || bad "memory not flat" "${rss} KB"
eq "50 MB output: tail within 40 lines" "$([ "$(jq -r '.results[0].tail' <<<"$out" | wc -l)" -le 40 ] && echo y)" y
eq "50 MB output: tail within 8000 bytes" "$([ "$(jq -r '.results[0].tail' <<<"$out" | wc -c)" -le 8001 ] && echo y)" y
r="$(mkrepo longline $'head -c 5000000 /dev/zero | tr "\\0" x; echo')"
out="$(run --dir "$r")"
eq "5 MB single line is truncated" "$([ "$(jq -r '.results[0].tail' <<<"$out" | wc -c)" -le 501 ] && echo y)" y
eq "  and not empty" "$([ "$(jq -r '.results[0].tail|length' <<<"$out")" -gt 100 ] && echo y)" y

# --- bad timeout values still give one JSON object ---
for tv in nan inf -5 0 abc ""; do
  r="$(mkrepo to-"${tv:-empty}" 'true')"
  statuscheck "CLAUDE_CHECKS_TIMEOUT='$tv'" "$r" passed 0 "CLAUDE_CHECKS_TIMEOUT=$tv"
done

# --- stamp directory problems ---
if [ "$(id -u)" != 0 ]; then
  r="$(mkrepo ro 'true')"; mkdir "$r/.git/claude-checks"; chmod 500 "$r/.git/claude-checks"
  statuscheck "unwritable stamp dir" "$r" error 2; chmod 700 "$r/.git/claude-checks"
fi
r="$(mkrepo link 'true')"; mkdir "$T/linktarget"; ln -s "$T/linktarget" "$r/.git/claude-checks"; touch -d '20 days ago' "$T/linktarget/old.json"
out="$(run --dir "$r")"; rc=$?
eq "symlinked claude-checks: error" "$(jq -r .status <<<"$out")" error; eq "  exit 2" "$rc" 2
eq "  target untouched (no write, no prune)" "$(ls "$T/linktarget")" old.json
r="$(mkrepo asfile 'true')"; echo x > "$r/.git/claude-checks"
out="$(run --dir "$r")"; rc=$?
eq "claude-checks is a file: error" "$(jq -r .status <<<"$out")" error; eq "  exit 2" "$rc" 2

# --- reuse of checks Craft Stack already passed ---
# A stub engine answers `run passed` with $STUB_OUT and logs each call to $STUB_LOG.
stub="$T/stub-engine.mjs"
cat > "$stub" <<'JS'
import { appendFileSync, readFileSync } from 'node:fs';
const mode = process.env.STUB_MODE;
if (process.env.STUB_LOG) appendFileSync(process.env.STUB_LOG, process.argv.slice(2).join(' ') + '\n');
if (mode === 'old') { console.error('{"error":"Unknown command: run passed"}'); process.exit(1); }
else if (mode === 'hang') setTimeout(() => {}, 60000);
else if (mode === 'badjson') console.log('{nope');
else { console.log(readFileSync(process.env.STUB_OUT, 'utf8')); if (mode === 'nonzero') process.exit(1); }
JS
export STUB_OUT="$T/stub.json" STUB_LOG="$T/stub.log"
# entry ID STATUS WORD...  one `run passed` check entry
entry() { local id="$1" st="$2"; shift 2; jq -nc --arg i "$id" --arg s "$st" '{id:$i,command:$ARGS.positional[0],args:$ARGS.positional[1:],status:$s,runId:"run-1",receipt:(".craft/runs/run-1/checks/"+$i+".json")}' --args -- "$@"; }
answer() { printf '%s\n' "$@" | jq -sc '{sourceHash:"abc",checks:.}' > "$STUB_OUT"; }
receipts() { local i; mkdir -p "$1/.craft/runs/run-1/checks"; for i in a b c; do echo '{}' > "$1/.craft/runs/run-1/checks/$i.json"; done; }
# craftrepo NAME CHECKS: one.sh and two.sh log each execution to $T/NAME.ran
craftrepo() {
  local d="$T/$1"; git init -q "$d"; mkdir -p "$d/.claude" "$d/.craft"
  echo "echo one >> '$T/$1.ran'" > "$d/one.sh"; echo "echo two >> '$T/$1.ran'" > "$d/two.sh"
  printf '%s\n' "${2:-sh one.sh}" > "$d/.claude/git-checks"; echo '{}' > "$d/.craft/config.json"
  printf '.craft/runs/\n.craft/runtime/\n' > "$d/.gitignore"
  git -C "$d" add -A; git -C "$d" commit -qm init; receipts "$d"; echo "$d"
}
crun() { CLAUDE_CHECKS_ENGINE="$stub" run "$@"; }
ran() { cat "$T/$1.ran" 2>/dev/null | tr '\n' ' '; }
valid() { python3 -I -B "$hooks/_checks_stamp.py" valid "$(git -C "$1" rev-parse --absolute-git-dir)" "$(git -C "$1" rev-parse HEAD)" "$1" "${@:2}" && echo yes || echo no; }

r="$(craftrepo re-all $'sh one.sh\nsh two.sh')"; answer "$(entry a passed sh one.sh)" "$(entry b passed sh two.sh)"
: > "$STUB_LOG"; out="$(crun --dir "$r")"; rc=$?
eq "reuse: exact match exits 0" "$rc" 0
eq "reuse: status passed" "$(jq -r .status <<<"$out")" passed
eq "reuse: commands not executed" "$(ran re-all)" ""
eq "reuse: result fields" "$(jq -c '.results[0]|[.exit,.seconds,.reused]' "$r"/.git/claude-checks/*.json)" '[0,0,{"runId":"run-1","receipt":".craft/runs/run-1/checks/a.json"}]'
eq "reuse: stamp valid for the readers" "$(valid "$r")" yes
eq "reuse: stamp version 1" "$(jq -r .version "$r"/.git/claude-checks/*.json)" 1
eq "reuse: engine asked for this root" "$(cat "$STUB_LOG")" "run passed --project $r"

r="$(craftrepo re-part $'sh one.sh\nsh two.sh')"; answer "$(entry a passed sh one.sh)" "$(entry b missing sh two.sh)"
out="$(crun --dir "$r")"
eq "all or nothing: one missing, every command runs" "$(ran re-part)" "one two "
eq "  nothing marked reused" "$(jq -c '[.results[].reused]' "$r"/.git/claude-checks/*.json)" '[null,null]'
eq "  stamp valid" "$(valid "$r")" yes

# reran NAME EXPECT_RAN [ENV...]: a fresh repo, default answer, nothing may be reused
reran() {
  local n="$1" want="$2" r o rc; shift 2; r="$(craftrepo "$n")"; receipts "$r"
  o="$(env CLAUDE_CHECKS_ENGINE="$stub" "$@" bash "$rc_script" --dir "$r" 2>/dev/null)"; rc=$?
  eq "no reuse ($n): runs as today" "$rc $(jq -r .status <<<"$o") $(ran "$n")" "0 passed $want"
}
answer "$(entry a missing sh one.sh)"; reran missing "one "
answer "$(entry a passed sh one.sh -x)"; reran diffargs "one "
answer "$(entry a passed sh two.sh)"; reran othercmd "one "
answer "$(entry a passed sh one.sh)" "$(entry b missing sh one.sh)"; reran twoentries "one "
answer "$(entry a passed sh one.sh)"
reran oldengine "one " STUB_MODE=old
reran badjson "one " STUB_MODE=badjson
reran nonzero "one " STUB_MODE=nonzero
s0=$SECONDS; reran timeout "one " STUB_MODE=hang CLAUDE_CHECKS_REUSE_TIMEOUT=1
[ $((SECONDS - s0)) -lt 15 ] && ok "reuse query is cut off" || bad "reuse query not cut off"
reran offswitch "one " CLAUDE_CHECKS_REUSE=0
reran noengine "one " CLAUDE_CHECKS_ENGINE="$T/nope.mjs"
ln -s "$stub" "$T/stublink.mjs"; reran linkedengine "one " CLAUDE_CHECKS_ENGINE="$T/stublink.mjs"
reran nonode "one " PATH="$(mkdir -p "$T/nonode"; for b in bash sh git python3 env dirname readlink; do ln -sf "$(command -v $b)" "$T/nonode/$b"; done; echo "$T/nonode")"
answer "$(entry a passed sh one.sh)"; jq -c 'del(.sourceHash)' "$STUB_OUT" > "$STUB_OUT.n"; mv "$STUB_OUT.n" "$STUB_OUT"; reran nosourcehash "one "
answer "$(entry a passed sh one.sh | jq -c '.runId=7')"; reran badrunid "one "
echo '[]' > "$STUB_OUT"; reran notobject "one "

for line in 'sh one.sh && true' 'sh one.sh; true' 'X=1 sh one.sh' 'sh one.sh $HOME' 'sh one.sh > /dev/null' 'sh one.s?' 'sh one.sh | cat'; do
  n="shell-$RANDOM"; r="$(craftrepo "$n" "$line")"
  read -r -a words <<<"$line"; answer "$(entry a passed "${words[@]}")"; crun --dir "$r" >/dev/null
  eq "no reuse (shell syntax: $line)" "$(ran "$n")" "one "
done

answer "$(entry a passed sh one.sh)"
r="$(craftrepo re-nocraft)"; git -C "$r" rm -q .craft/config.json; git -C "$r" commit -qm x; : > "$STUB_LOG"; crun --dir "$r" >/dev/null
eq "no .craft/config.json: runs, engine not asked" "$(ran re-nocraft)|$(cat "$STUB_LOG")" "one |"
r="$(craftrepo re-dirty)"; echo x >> "$r/one.sh"; out="$(crun --dir "$r")"; rc=$?
eq "dirty tree still refused" "$rc $(jq -r .status <<<"$out") $(ls "$r/.git/claude-checks" 2>/dev/null | wc -l)" "3 dirty 0"

# a passed entry whose receipt is missing, or files the source hash does not cover
r="$(craftrepo re-noreceipt)"; rm -r "$r/.craft/runs"; crun --dir "$r" >/dev/null; eq "no reuse: receipt file absent" "$(ran re-noreceipt)" "one "
r="$(craftrepo re-mode)"; sleep 0.1; chmod +x "$r/two.sh"; git -C "$r" commit -qam mode; crun --dir "$r" >/dev/null
eq "no reuse: tracked file mode changed after the receipt" "$(ran re-mode)" "one "
r="$(craftrepo re-touched)"; sleep 0.1; touch "$r/two.sh"; crun --dir "$r" >/dev/null
eq "no reuse: tracked file written after the receipt" "$(ran re-touched)" "one "
r="$(craftrepo re-engine)"; mkdir -p "$r/.craft/engine"; echo x > "$r/.craft/engine/lib.sh"; git -C "$r" add -A; git -C "$r" commit -qm e; receipts "$r"; crun --dir "$r" >/dev/null
eq "no reuse: tracked file the source hash leaves out" "$(ran re-engine)" "one "
# recrepo NAME: two change records committed before the receipts
recrepo() {
  local d; d="$(craftrepo "$1")"; mkdir -p "$d/docs/context/changes"
  echo a > "$d/docs/context/changes/2026-01-01-aaaa-one.md"; echo b > "$d/docs/context/changes/2026-01-02-bbbb-two.md"
  git -C "$d" add -A; git -C "$d" commit -qm rec; receipts "$d"; echo "$d"
}
recchange() {  # NAME LABEL EXPECT_RAN COMMAND...
  local n="$1" label="$2" want="$3" r; shift 3; r="$(recrepo "$n")"; sleep 0.1
  (cd "$r" && "$@" && git add -A && git commit -qm change --allow-empty); crun --dir "$r" >/dev/null
  eq "$label" "$(ran "$n")" "$want"
}
recchange rec-same "reuse: records older than the receipt" "" true
recchange rec-add "no reuse: change record added after the receipt" "one " sh -c 'echo TODO > docs/context/changes/2026-01-03-cccc-new.md'
recchange rec-edit "no reuse: change record edited" "one " sh -c 'echo TODO >> docs/context/changes/2026-01-01-aaaa-one.md'
recchange rec-del "no reuse: change record deleted" "one " git rm -q docs/context/changes/2026-01-01-aaaa-one.md
recchange rec-ren "no reuse: change record renamed" "one " git mv docs/context/changes/2026-01-01-aaaa-one.md docs/context/changes/2026-01-09-zzzz-one.md
recchange rec-all "no reuse: every record and the folder deleted" "one " git rm -qr docs/context/changes

# a stamp for this HEAD that did not pass is never replaced by an older Craft pass
for bad_status in failed dirty_after garbage passed; do
  r="$(craftrepo "st-$bad_status")"; sp="$r/.git/claude-checks/$(git -C "$r" rev-parse HEAD).json"; mkdir -p "$r/.git/claude-checks"
  if [ "$bad_status" = garbage ]; then echo '{nope' > "$sp"; else jq -nc --arg s "$bad_status" '{version:1,status:$s}' > "$sp"; fi
  crun --dir "$r" >/dev/null
  if [ "$bad_status" = passed ]; then eq "reuse: an earlier passing stamp does not block it" "$(ran "st-$bad_status")" ""
  else eq "no reuse: existing $bad_status stamp for HEAD" "$(ran "st-$bad_status")" "one "; fi
done

r="$(craftrepo re-ctx 'node x.mjs context lint')"; echo "require('fs').appendFileSync('$T/re-ctx.ran','one\\n')" > "$r/x.js"; echo "import './x.js'" > "$r/x.mjs"; git -C "$r" add -A; git -C "$r" commit -qm x; receipts "$r"
answer "$(entry a passed node x.mjs context lint)"; crun --dir "$r" >/dev/null; eq "no reuse: context lint reads Git history" "$(ran re-ctx)" "one "

# a failed stamp for another commit with the same tree blocks too (an amend keeps the files)
r="$(craftrepo st-amend 'sh gate.sh')"; printf 'echo gate >> %s\n[ -z "$BREAK" ]\n' "'$T/st-amend.ran'" > "$r/gate.sh"; git -C "$r" add -A; git -C "$r" commit -qm g; receipts "$r"
answer "$(entry a passed sh gate.sh)"
BREAK=1 CLAUDE_CHECKS_REUSE=0 crun --dir "$r" >/dev/null; old="$(git -C "$r" rev-parse HEAD)"; : > "$T/st-amend.ran"
git -C "$r" commit -q --amend -m reworded
BREAK=1 crun --dir "$r" >/dev/null; rc=$?
eq "no reuse: amend after a failed run runs the checks" "$rc $(ran st-amend) $([ "$old" != "$(git -C "$r" rev-parse HEAD)" ] && echo new-head)" "1 gate  new-head"
answer "$(entry a passed sh one.sh)"
for other in same different; do
  r="$(craftrepo "st-tree-$other")"; mkdir -p "$r/.git/claude-checks"; t="$(git -C "$r" rev-parse HEAD^{tree})"; [ "$other" = same ] || t=0000
  jq -nc --arg t "$t" '{version:1,status:"failed",tree:$t}' > "$r/.git/claude-checks/1111.json"; echo '{nope' > "$r/.git/claude-checks/2222.json"
  crun --dir "$r" >/dev/null
  if [ "$other" = same ]; then eq "no reuse: failed stamp for another commit, same tree" "$(ran "st-tree-$other")" "one "
  else eq "reuse: a failed stamp for a different tree and an unreadable one do not block" "$(ran "st-tree-$other")" ""; fi
done

# --build
pkg() { local d; d="$(craftrepo "$1")"; git -C "$d" rm -q .claude/git-checks
  jq -nc --arg l "sh one.sh" '{scripts:{lint:$l,build:"sh two.sh"}}' > "$d/package.json"; git -C "$d" add -A; git -C "$d" commit -qm p; receipts "$d"; echo "$d"; }
r="$(pkg re-build-miss)"; answer "$(entry a passed npm run lint)" "$(entry b missing npm run build)"
if command -v npm >/dev/null; then
  crun --dir "$r" --build >/dev/null; eq "--build with build not passed reuses nothing" "$(ran re-build-miss)" "one two "
  r="$(pkg re-build-hit)"; answer "$(entry a passed npm run lint)" "$(entry b passed npm run build)"
  crun --dir "$r" --build >/dev/null; eq "--build with build passed reuses" "$(ran re-build-hit)" ""
fi
r="$(craftrepo re-build-none)"; answer "$(entry a passed sh one.sh)"; crun --dir "$r" --build >/dev/null
eq "--build without a build command reuses nothing" "$(ran re-build-none)" "one "

r="$(craftrepo re-after $'sh one.sh\ntouch newfile')"; answer "$(entry a passed sh one.sh)"; out="$(crun --dir "$r")"
eq "reuse: the clean-tree check still applies" "$(jq -r .status <<<"$out")" dirty_after
r="$(craftrepo re-transient $'cp two.sh two.saved\necho changed > two.sh\nsleep 0.1\ncp two.saved two.sh\nrm two.saved')"
answer "$(entry a passed sh one.sh)"; out="$(crun --dir "$r")"; rc=$?
eq "source edit reverted during checks: dirty_after" "$(jq -r .status <<<"$out")" dirty_after
eq "source edit reverted during checks: exit 3" "$rc" 3
eq "source edit reverted during checks: stamp is invalid" "$(valid "$r")" no

# --- engine discovery ---
r="$(craftrepo re-vendored)"; mkdir -p "$r/.craft/engine/bin"; echo '.craft/engine/' >> "$r/.gitignore"; git -C "$r" commit -qam ig; cp "$stub" "$r/.craft/engine/bin/craft-stack.mjs"; receipts "$r"
run --dir "$r" >/dev/null; eq "engine found in .craft/engine" "$(ran re-vendored)" ""
plug="$T/plug"; mkdir -p "$plug/bin" "$T/cfg/plugins"; cp "$stub" "$plug/bin/craft-stack.mjs"
plugins() { jq -nc --arg s "$1" --arg p "$2" --arg i "$plug" '{version:2,plugins:{"craft-stack@craft-stack":[{scope:$s,projectPath:$p,installPath:$i}]}}' > "$T/cfg/plugins/installed_plugins.json"; }
r="$(craftrepo re-plug-user)"; plugins user ""; CLAUDE_CONFIG_DIR="$T/cfg" run --dir "$r" >/dev/null; eq "engine found: user plugin" "$(ran re-plug-user)" ""
r="$(craftrepo re-plug-local)"; plugins local "$r"; CLAUDE_CONFIG_DIR="$T/cfg" run --dir "$r" >/dev/null; eq "engine found: this repo's local plugin" "$(ran re-plug-local)" ""
r="$(craftrepo re-plug-other)"; plugins local "$T/elsewhere"; CLAUDE_CONFIG_DIR="$T/cfg" run --dir "$r" >/dev/null; eq "another project's plugin is not used" "$(ran re-plug-other)" "one "
r="$(craftrepo re-plug-wt)"; plugins local "$r"; git -C "$r" worktree add -q -b w "$T/re-plug-wtl"; receipts "$T/re-plug-wtl"
CLAUDE_CONFIG_DIR="$T/cfg" run --dir "$T/re-plug-wtl" >/dev/null; eq "engine found from a linked worktree" "$(ran re-plug-wt)" ""

# only the first existing candidate is asked: its failure is never overruled by the vendored one
first="$plug/bin/craft-stack.mjs"
# twoengines NAME: an installed user plugin engine plus a vendored engine that says passed
twoengines() {
  local d; d="$(craftrepo "$1")"; mkdir -p "$d/.craft/engine/bin"; echo '.craft/engine/' >> "$d/.gitignore"
  git -C "$d" commit -qam ig; cp "$stub" "$d/.craft/engine/bin/craft-stack.mjs"; receipts "$d"; echo "$d"
}
plugins user ""
r="$(twoengines re-first-exit)"; echo 'process.exit(1);' > "$first"
CLAUDE_CONFIG_DIR="$T/cfg" run --dir "$r" >/dev/null; eq "no reuse: first engine exits 1, vendored says passed" "$(ran re-first-exit)" "one "
r="$(twoengines re-first-bad)"; echo "console.log('{nope');" > "$first"
CLAUDE_CONFIG_DIR="$T/cfg" run --dir "$r" >/dev/null; eq "no reuse: first engine output malformed, vendored says passed" "$(ran re-first-bad)" "one "
r="$(twoengines re-first-link)"; rm "$first"; ln -s "$stub" "$first"
CLAUDE_CONFIG_DIR="$T/cfg" run --dir "$r" >/dev/null; eq "no reuse: first engine is a link, vendored says passed" "$(ran re-first-link)" "one "
r="$(twoengines re-first-gone)"; rm "$first"
CLAUDE_CONFIG_DIR="$T/cfg" run --dir "$r" >/dev/null; eq "missing plugin engine gives way to the vendored one" "$(ran re-first-gone)" ""

# only an absent thing gives way: a list or engine that cannot be read means no reuse
ip="$T/cfg/plugins/installed_plugins.json"; cp "$stub" "$first"
r="$(twoengines re-list-bad)"; echo '{nope' > "$ip"
CLAUDE_CONFIG_DIR="$T/cfg" run --dir "$r" >/dev/null; eq "no reuse: corrupt plugin list, vendored says passed" "$(ran re-list-bad)" "one "
r="$(twoengines re-list-none)"; echo '{"version":2,"plugins":{}}' > "$ip"
CLAUDE_CONFIG_DIR="$T/cfg" run --dir "$r" >/dev/null; eq "no craft-stack entry gives way to the vendored engine" "$(ran re-list-none)" ""
if [ "$(id -u)" != 0 ]; then
  plugins user ""
  r="$(twoengines re-list-locked)"; chmod 000 "$ip"
  CLAUDE_CONFIG_DIR="$T/cfg" run --dir "$r" >/dev/null; eq "no reuse: unreadable plugin list, vendored says passed" "$(ran re-list-locked)" "one "
  chmod 644 "$ip"
  r="$(twoengines re-bin-locked)"; chmod 000 "$plug/bin"
  CLAUDE_CONFIG_DIR="$T/cfg" run --dir "$r" >/dev/null; eq "no reuse: unsearchable engine folder, vendored says passed" "$(ran re-bin-locked)" "one "
  chmod 755 "$plug/bin"
fi

# --- real engine: a real pass is reused, older source never is ---
real="${CHECKS_TEST_REAL_ENGINE:-}"
if [ -f "$real" ]; then
  r="$T/real"; git init -q "$r"; mkdir -p "$r/.claude" "$r/.craft"
  echo "require('fs').appendFileSync('$T/real.ran','run\\n')" > "$r/check.js"; echo 'node check.js' > "$r/.claude/git-checks"
  printf '.craft/runs/\n.craft/runtime/\n' > "$r/.gitignore"
  echo '{"schemaVersion":1,"verification":{"commands":[{"id":"c","command":"node","args":["check.js"]}],"baseline":false},"limits":{"maxAttempts":3,"maxNoProgress":2}}' > "$r/.craft/config.json"
  git -C "$r" add -A; git -C "$r" commit -qm init
  cs() { (cd "$r" && env -u CLAUDE_CODE_SESSION_ID -u CRAFT_SESSION node "$real" "$@" --project "$r" 2>&1); }
  mkdir -p "$r/.craft/runtime"
  echo '{"goal":"Run the checks","playbook":"verify","executionMode":"standalone","criteria":[{"id":"c1","description":"The checks run"}]}' > "$r/.craft/runtime/START.json"
  id="$(cs run start --file .craft/runtime/START.json --session sess1 | jq -r .runId)"
  cs run record --summary Scouted. --run "$id" --session sess1 >/dev/null
  cs run verify --run "$id" --session sess1 >/dev/null
  cs run stop --run "$id" --session sess1 >/dev/null
  : > "$T/real.ran"
  CLAUDE_CHECKS_ENGINE="$real" run --dir "$r" >/dev/null
  eq "real engine: a real pass is reused" "$(ran real)|$(jq -r '.results[0].reused.runId' "$r"/.git/claude-checks/"$(git -C "$r" rev-parse HEAD)".json)" "|$id"
  eq "real engine: reused stamp valid" "$(valid "$r")" yes
  rcpt="$(jq -r '.results[0].reused.receipt' "$r"/.git/claude-checks/*.json)"
  # The receipt is made newer than every file, so only the engine's source hash can refuse.
  echo '// edit' >> "$r/check.js"; git -C "$r" commit -qam edit; sleep 0.1; touch "$r/$rcpt"
  # Control: a stub that says passed is believed here, so timestamps do not block this case.
  answer "$(entry c passed node check.js | jq -c --arg p "$rcpt" '.receipt=$p')"; : > "$T/real.ran"; crun --dir "$r" >/dev/null
  eq "real engine: control, only the source hash can refuse here" "$(ran real)" ""
  rm -r "$r/.git/claude-checks"
  CLAUDE_CHECKS_ENGINE="$real" run --dir "$r" >/dev/null
  eq "real engine: after an edit and a commit the check runs again" "$(ran real)|$(jq -r '.results[0].reused' "$r"/.git/claude-checks/"$(git -C "$r" rev-parse HEAD)".json)" "run |null"
else
  echo "skip - real Craft Stack engine not configured"
fi

# --- git-checks fallback to the main checkout ---
# mklinked NAME CHECKS: a repo whose .claude/git-checks is untracked and excluded, plus a linked worktree
mklinked() {
  local d="$T/$1"; git init -q "$d"; echo a > "$d/a.txt"; git -C "$d" add -A; git -C "$d" commit -qm init
  mkdir -p "$d/.claude"; printf "$2" > "$d/.claude/git-checks"; echo .claude/ >> "$d/.git/info/exclude"
  git -C "$d" worktree add -q -b w "$T/$1-wt"; echo "$T/$1-wt"
}
mktracked() {
  local d="$T/$1"; git init -q "$d"; echo a > "$d/a.txt"; mkdir -p "$d/.claude"
  printf "$2" > "$d/.claude/git-checks"; git -C "$d" add -A; git -C "$d" commit -qm init
  git -C "$d" worktree add -q -b w "$T/$1-wt"; echo "$T/$1-wt"
}
w="$(mklinked fb 'echo from-main\n')"
eq "linked worktree uses the main checkout's file" "$(detect "$w" False)" '["echo from-main"]'
out="$(run --dir "$w")"; eq "  and the run passes with it" "$(jq -r '.status+" "+.results[0].cmd' <<<"$out")" "passed echo from-main"
eq "  and the gate reader agrees" "$(valid "$w")" yes
mkdir -p "$w/.claude"; echo 'echo own' > "$w/.claude/git-checks"; eq "the worktree's own file wins" "$(detect "$w" False)" '["echo own"]'
w="$(mklinked fbnone 'none\n')"; echo '{"scripts":{"lint":"l"}}' > "$w/package.json"; eq "fallback 'none' opts out" "$(detect "$w" False)" '[]'
w="$(mktracked fbdeleted 'none\n')"; git -C "$w" rm -q .claude/git-checks; git -C "$w" commit -qm delete
eq "deleted tracked list does not inherit main checkout" "$(detect "$w" False)" '[]'
w="$(mklinked fbempty '')"; eq "empty fallback file is a detection error" "$(detect "$w" False 2>&1 | grep -c DetectionError | sed "s/^[1-9].*/ok/")" ok
out="$(run --dir "$w")"; eq "  runner reports it" "$? $(jq -r .status <<<"$out")" "2 error"
if [ "$(id -u)" != 0 ]; then
  w="$(mklinked fbunread 'true\n')"; chmod 000 "$T/fbunread/.claude/git-checks"
  eq "unreadable fallback file is a detection error" "$(detect "$w" False 2>&1 | grep -c DetectionError | sed "s/^[1-9].*/ok/")" ok
  chmod 644 "$T/fbunread/.claude/git-checks"
fi
w="$(mklinked fbdir 'true\n')"; rm "$T/fbdir/.claude/git-checks"; mkdir "$T/fbdir/.claude/git-checks"
eq "non-regular fallback is a detection error" "$(detect "$w" False 2>&1 | grep -c DetectionError | sed "s/^[1-9].*/ok/")" ok
if [ "$(id -u)" != 0 ]; then
  w="$(mklinked fblocked 'false\n')"; chmod 000 "$T/fblocked/.claude"
  eq "unsearchable main .claude is a detection error" "$(detect "$w" False 2>&1 | grep -c DetectionError | sed "s/^[1-9].*/ok/")" ok
  out="$(run --dir "$w")"; eq "  runner reports it, not none_detected" "$? $(jq -r .status <<<"$out")" "2 error"
  chmod 755 "$T/fblocked/.claude"
fi
# bare repo: no main checkout, even with a stray file beside it
src="$(mkrepo baresrc)"; git clone -q --bare "$src" "$T/holder/.git" 2>/dev/null; mkdir -p "$T/holder/.claude"; echo 'echo stray' > "$T/holder/.claude/git-checks"
git -C "$T/holder/.git" worktree add -q -b w "$T/bare-wt"; eq "bare repo: no fallback" "$(detect "$T/bare-wt" False)" '[]'
# submodule: its own checkout is not a linked worktree; a worktree of it falls back to the submodule checkout, not the superproject
sup="$(mkrepo super)"; git -C "$sup" -c protocol.file.allow=always submodule --quiet add "$src" sub; git -C "$sup" commit -qm sub
mkdir -p "$sup/.claude" "$sup/sub/.claude"; echo 'echo super' > "$sup/.claude/git-checks"
eq "submodule checkout does not take the superproject's file" "$(detect "$sup/sub" False)" '[]'
echo 'echo sub-main' > "$sup/sub/.claude/git-checks"; git -C "$sup/sub" worktree add -q -b w "$T/sub-wt"
eq "worktree of a submodule uses the submodule checkout's file" "$(detect "$T/sub-wt" False)" '["echo sub-main"]'

# --- this repository's own declaration ---
repo_root="$(cd "$hooks/../../.." && pwd)"
eq "this repo declares run-tests.sh as its check" "$(detect "$repo_root" False)" '["bash ai-code-agents/claude/local-hooks/tests/run-tests.sh"]'

# --- usage ---
out="$(run --bogus)"; rc=$?; eq "unknown argument exits 2" "$rc" 2
r="$(mkrepo buildflag 'true')"; out="$(run --dir "$r" --build)"; eq "--build accepted" "$(jq -r .status <<<"$out")" passed

echo
echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
