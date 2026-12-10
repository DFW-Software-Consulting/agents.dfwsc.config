#!/usr/bin/env bash
# Payload-driven tests for the domain hook router (hook-router.sh, _hook_router.py) and
# the shared resolver (_hook_domain.py). Throwaway repos under mktemp -d, a temporary HOME
# (the conf and off-file are read from it, never from the real ~/.claude), no network.
# The router is tested from an isolated copy so test children never touch the real domains/.
# Usage: local-hooks/tests/run-hook-router-tests.sh
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
hooks="$(cd "$here/.." && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp/home"; mkdir -p "$HOME/.claude" "$HOME/craftDigital" "$HOME/dfwsc"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null
unset CLAUDE_HOOK_ROUTER CLAUDE_HOOK_ROUTER_OFF_FILE XDG_CACHE_HOME CLAUDE_PROJECT_DIR
pass=0; fail=0
ok()  { pass=$((pass + 1)); echo "ok   - $1"; }
bad() { fail=$((fail + 1)); echo "FAIL - $1"; [ -n "${2:-}" ] && echo "       $2"; }
eq()  { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "want [$3] got [$2]"; fi; }
now_ms() { echo $(( $(date +%s%N) / 1000000 )); }

mkrepo() {  # DIR BRANCH [ORIGIN_URL]
  git init -q -b main "$1"
  git -C "$1" config user.email t@example.invalid; git -C "$1" config user.name t
  git -C "$1" commit -q --allow-empty -m base
  if [ -n "${3:-}" ]; then git -C "$1" remote add origin "$3"; fi
  git -C "$1" checkout -q -b "$2"
}

# ---------- resolver ----------
dom() {  # PAYLOAD -> space-joined domain names
  printf '%s' "$1" | python3 -I -B "$hooks/_hook_domain.py" 2>"$tmp/dom.err" | tr '\n' ' ' | sed 's/ $//'
}
cwdp() { jq -nc --arg d "$1" '{hook_event_name:"PreToolUse",tool_name:"Glob",cwd:$d}'; }
bashp() { jq -nc --arg c "$1" --arg d "$2" '{hook_event_name:"PreToolUse",tool_name:"Bash",cwd:$d,tool_input:{command:$c}}'; }
filep() { jq -nc --arg t "$1" --arg f "$2" --arg d "$3" '{hook_event_name:"PreToolUse",tool_name:$t,cwd:$d,tool_input:{file_path:$f}}'; }

cr="$HOME/craftDigital/app"; mkrepo "$cr" main
dr="$HOME/dfwsc/app"; mkrepo "$dr" main
eq "resolver: main checkout under craft root" "$(dom "$(cwdp "$cr")")" "craft"
eq "resolver: main checkout under dfwsc root" "$(dom "$(cwdp "$dr")")" "dfwsc"
mkdir -p "$cr/src/deep"
eq "resolver: subdirectory of a craft repo" "$(dom "$(cwdp "$cr/src/deep")")" "craft"
mkdir -p "$tmp/wt"; git -C "$cr" worktree add -q -b wtb "$tmp/wt/app-wt" 2>/dev/null
eq "resolver: linked worktree outside both roots maps to its main (craft)" "$(dom "$(cwdp "$tmp/wt/app-wt")")" "craft"
git -C "$dr" worktree add -q -b wtd "$tmp/wt/dapp-wt" 2>/dev/null
eq "resolver: linked worktree of a dfwsc repo maps to dfwsc" "$(dom "$(cwdp "$tmp/wt/dapp-wt")")" "dfwsc"
# a worktree placed INSIDE the other domain's root still follows its main
git -C "$cr" worktree add -q -b wtx "$HOME/dfwsc/stray-wt" 2>/dev/null
eq "resolver: craft worktree sitting under the dfwsc root is craft" "$(dom "$(cwdp "$HOME/dfwsc/stray-wt")")" "craft"
sub="$tmp/subsrc"; mkrepo "$sub" main
git -C "$dr" -c protocol.file.allow=always submodule add -q "$sub" vendor/sub >/dev/null 2>&1
eq "resolver: submodule maps to its own top level (inside dfwsc)" "$(dom "$(cwdp "$dr/vendor/sub")")" "dfwsc"
mkdir -p "$HOME/craftDigital/outer"; mkrepo "$HOME/craftDigital/outer/inner" main
eq "resolver: nested repo under a craft folder" "$(dom "$(cwdp "$HOME/craftDigital/outer/inner")")" "craft"
mkdir -p "$HOME/craftDigital/plain"
eq "resolver: non-repo dir under a root uses the dir itself" "$(dom "$(cwdp "$HOME/craftDigital/plain")")" "craft"
mkdir -p "$tmp/elsewhere"
eq "resolver: dir outside both roots is empty" "$(dom "$(cwdp "$tmp/elsewhere")")" ""
mkrepo "$tmp/elsewhere/r" main
eq "resolver: repo outside both roots is empty" "$(dom "$(cwdp "$tmp/elsewhere/r")")" ""
mkdir -p "$HOME/craftDigital-evil/r"
eq "resolver: sibling folder sharing a name prefix does not match" "$(dom "$(cwdp "$HOME/craftDigital-evil/r")")" ""
gone="$HOME/craftDigital/gone"; mkdir -p "$gone"; rmdir "$gone"
out="$(dom "$(cwdp "$gone")")"; eq "resolver: deleted cwd gives empty" "$out" ""
[ ! -s "$tmp/dom.err" ] && ok "resolver: deleted cwd writes no error" || bad "resolver: deleted cwd writes no error" "$(cat "$tmp/dom.err")"
eq "resolver: no cwd gives empty" "$(dom '{"tool_name":"Glob"}')" ""
eq "resolver: payload that is not JSON gives empty" "$(dom 'not json')" ""
eq "resolver: Bash cd into a craft repo from a dfwsc cwd (targets and cwd both count)" "$(dom "$(bashp "cd '$cr' && git status" "$dr")")" "craft dfwsc"
eq "resolver: Bash cd into craft then a non-git command" "$(dom "$(bashp "cd '$cr' && make test" "$dr")")" "craft dfwsc"
eq "resolver: Bash git -C into craft from dfwsc cwd" "$(dom "$(bashp "git -C '$cr' status" "$dr")")" "craft dfwsc"
eq "resolver: Bash git -C into craft from a cwd outside the roots" "$(dom "$(bashp "git -C '$cr' status" "$tmp/elsewhere")")" "craft"
eq "resolver: grep -C 3 is not a directory flag" "$(dom "$(bashp "grep -C 3 foo f" "$cr")")" "craft"
eq "resolver: diff -C 3 is not a directory flag" "$(dom "$(bashp "diff -C 3 a b" "$cr")")" "craft"
eq "resolver: cd to a dir outside the roots keeps the cwd domain" "$(dom "$(bashp "cd '$tmp/elsewhere' && git push" "$cr")")" "craft"
eq "resolver: make -C is a directory flag" "$(dom "$(bashp "make -C '$cr' test" "$tmp/elsewhere")")" "craft"
eq "resolver: cd -P skips the option" "$(dom "$(bashp "cd -P '$cr' && make" "$tmp/elsewhere")")" "craft"
eq "resolver: cd -- skips the option marker" "$(dom "$(bashp "cd -- '$cr' && make" "$tmp/elsewhere")")" "craft"
eq "resolver: Bash with no directory uses the cwd" "$(dom "$(bashp "ls -la" "$dr")")" "dfwsc"
eq "resolver: Bash in a craft cwd that cds into dfwsc" "$(dom "$(bashp "cd '$dr' && ls" "$cr")")" "dfwsc craft"
eq "resolver: Edit file_path decides, not cwd" "$(dom "$(filep Edit "$cr/src/a.ts" "$dr")")" "craft"
eq "resolver: Write into a directory that does not exist yet (ancestor walk)" "$(dom "$(filep Write "$cr/new/dir/f.ts" "$dr")")" "craft"
eq "resolver: Edit path with several missing levels in dfwsc" "$(dom "$(filep Edit "$dr/a/b/c/d.ts" "$cr")")" "dfwsc"
eq "resolver: Write to a new file in an existing dir" "$(dom "$(filep Write "$dr/new.txt" "$cr")")" "dfwsc"
eq "resolver: Read file_path" "$(dom "$(filep Read "$cr/x" "$dr")")" "craft"
eq "resolver: CLAUDE_PROJECT_DIR is the fallback when cwd is absent" "$(printf '%s' '{"tool_name":"Glob"}' | CLAUDE_PROJECT_DIR="$cr" python3 -I -B "$hooks/_hook_domain.py")" "craft"

# symlinked root
H2="$tmp/home2"; mkdir -p "$H2/.claude" "$tmp/realcraft"; ln -s "$tmp/realcraft" "$H2/craftDigital"
mkrepo "$tmp/realcraft/r" main
eq "resolver: symlinked root, cwd via the real path" "$(printf '%s' "$(cwdp "$tmp/realcraft/r")" | HOME="$H2" python3 -I -B "$hooks/_hook_domain.py")" "craft"
eq "resolver: symlinked root, cwd via the link" "$(printf '%s' "$(cwdp "$H2/craftDigital/r")" | HOME="$H2" python3 -I -B "$hooks/_hook_domain.py")" "craft"

# conf order, first match wins; custom names; comments; ~ expansion
mkdir -p "$HOME/craftDigital/sub"; mkrepo "$HOME/craftDigital/sub/r" main
printf '# roots\nouter=~/craftDigital\ninner=~/craftDigital/sub\n' >"$HOME/.claude/hook-domains.conf"
eq "resolver: conf order, first match wins (outer first)" "$(dom "$(cwdp "$HOME/craftDigital/sub/r")")" "outer"
printf 'inner=~/craftDigital/sub\nouter=~/craftDigital\n' >"$HOME/.claude/hook-domains.conf"
eq "resolver: conf order, first match wins (inner first)" "$(dom "$(cwdp "$HOME/craftDigital/sub/r")")" "inner"
eq "resolver: conf replaces the defaults" "$(dom "$(cwdp "$dr")")" ""
printf '# only comments\nnot a valid line\n' >"$HOME/.claude/hook-domains.conf"
eq "resolver: a conf with no valid lines falls back to the defaults" "$(dom "$(cwdp "$dr")")" "dfwsc"
grep -q 'no valid lines' "$HOME/.cache/claude-hooks/hook-router.log" 2>/dev/null && ok "resolver: that fallback is logged" || bad "resolver: fallback logged"
rm -f "$HOME/.claude/hook-domains.conf"
eq "resolver: defaults return when the conf is gone" "$(dom "$(cwdp "$dr")")" "dfwsc"
mkdir -p "$tmp/nogit"; for t in python3 dirname; do ln -s "$(command -v $t)" "$tmp/nogit/$t"; done
eq "resolver: git missing from PATH falls back to the dir itself" "$(printf '%s' "$(cwdp "$cr/src")" | PATH="$tmp/nogit" "$tmp/nogit/python3" -I -B "$hooks/_hook_domain.py")" "craft"

# ---------- router (isolated copy) ----------
iso="$tmp/iso/local-hooks"; mkdir -p "$iso"
cp "$hooks"/*.py "$hooks/_gate-common.sh" "$hooks/hook-router.sh" "$iso/" 2>/dev/null
rt="$iso/hook-router.sh"
mkchild() {  # DOMAIN EVENT NAME  (script body on stdin)
  mkdir -p "$iso/domains/$1/$2"; cat >"$iso/domains/$1/$2/$3"; chmod +x "$iso/domains/$1/$2/$3"
}
clearchildren() { rm -rf "$iso/domains"; mkdir -p "$iso/domains"; }
tp() {  # EVENT TOOL CWD -> payload
  jq -nc --arg e "$1" --arg t "$2" --arg d "$3" '{hook_event_name:$e,tool_name:$t,cwd:$d,tool_input:{command:"ls"}}'
}
rr() {  # EVENT PAYLOAD [extra router args]  -> out err rc
  local ev="$1" pl="$2"; shift 2
  local extra=("$@"); [ "${#extra[@]}" -gt 0 ] || extra=(--budget 20)
  printf '%s' "$pl" | bash "$rt" "$ev" "${extra[@]}" >"$tmp/o" 2>"$tmp/e"; rc=$?
  out="$(cat "$tmp/o")"; err="$(cat "$tmp/e")"
}
jqo() { jq -r "$1" <<<"$out" 2>/dev/null; }
logf="$HOME/.cache/claude-hooks/hook-router.log"

# fast path: git never called when no child matches
clearchildren
mkdir -p "$tmp/stub"; printf '#!/bin/sh\necho called >> "%s/git-called"\nexit 99\n' "$tmp" >"$tmp/stub/git"; chmod +x "$tmp/stub/git"
mkchild craft Stop only-stop <<'X'
#!/usr/bin/env bash
cat >/dev/null; echo hi
X
rm -f "$tmp/git-called"
out="$(printf '%s' "$(tp PostToolUse Bash "$cr")" | PATH="$tmp/stub:$PATH" bash "$rt" PostToolUse --budget 20 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && [ -z "$out" ] && [ ! -e "$tmp/git-called" ] && ok "fast path: no matching child, no git call, exit 0" || bad "fast path (no child for event)" "rc=$rc out=$out called=$(cat "$tmp/git-called" 2>/dev/null)"
mkchild craft PostToolUse only-edit <<'X'
#!/usr/bin/env bash
# matcher: Edit
cat >/dev/null; echo hi
X
out="$(printf '%s' "$(tp PostToolUse Bash "$cr")" | PATH="$tmp/stub:$PATH" bash "$rt" PostToolUse --budget 20 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && [ -z "$out" ] && [ ! -e "$tmp/git-called" ] && ok "fast path: matcher excludes the only child, no git call" || bad "fast path (matcher)" "rc=$rc called=$(cat "$tmp/git-called" 2>/dev/null)"

# single child: exec fidelity (same bytes as running it directly)
clearchildren
mkchild craft PreToolUse fid <<'X'
#!/usr/bin/env bash
in="$(cat; printf x)"; in="${in%x}"
printf 'OUT[%s]' "$in"
printf 'ERR[%s]' "$in" >&2
exit "${FID_RC:-0}"
X
pl="$(tp PreToolUse Bash "$cr")"
for want in 0 2 1; do
  printf '%s' "$pl" | FID_RC=$want "$iso/domains/craft/PreToolUse/fid" >"$tmp/d.out" 2>"$tmp/d.err"; drc=$?
  printf '%s' "$pl" | FID_RC=$want bash "$rt" PreToolUse --budget 20 >"$tmp/r.out" 2>"$tmp/r.err"; rrc=$?
  if [ "$drc" = "$rrc" ] && [ "$rrc" = "$want" ] && cmp -s "$tmp/d.out" "$tmp/r.out" && cmp -s "$tmp/d.err" "$tmp/r.err" && [ -s "$tmp/r.out" ]; then
    ok "single child: exec is byte-identical for exit $want (code, stdout, stderr)"
  else bad "single child exec fidelity, exit $want" "direct rc=$drc router rc=$rrc"; fi
done
head -c 200000 /dev/zero | tr '\0' 'a' >"$tmp/big.txt"; bigpl="$(jq -nc --arg d "$cr" --rawfile b "$tmp/big.txt" '{hook_event_name:"PreToolUse",tool_name:"Bash",cwd:$d,tool_input:{command:$b}}')"
printf '%s' "$bigpl" >"$tmp/big.json"
"$iso/domains/craft/PreToolUse/fid" <"$tmp/big.json" >"$tmp/d.out" 2>/dev/null
printf '%s' "$bigpl" | bash "$rt" PreToolUse --budget 20 >"$tmp/r.out" 2>/dev/null
cmp -s "$tmp/d.out" "$tmp/r.out" && ok "single child: a 200 KB payload reaches the child intact" || bad "single child large payload"

# domain filtering
clearchildren
mkchild craft PostToolUse who <<'X'
#!/usr/bin/env bash
cat >/dev/null; echo craft-ran
X
mkchild dfwsc PostToolUse who <<'X'
#!/usr/bin/env bash
cat >/dev/null; echo dfwsc-ran
X
rr PostToolUse "$(tp PostToolUse Bash "$cr")"; eq "domains: craft repo runs only the craft child; plain stdout of the single child is passed through" "$out" "craft-ran"
rr PostToolUse "$(tp PostToolUse Bash "$dr")"; eq "domains: dfwsc repo runs only the dfwsc child" "$out" "dfwsc-ran"
rr PostToolUse "$(tp PostToolUse Bash "$tmp/elsewhere")"; eq "domains: a dir outside both roots runs nothing" "$out" ""
rr PostToolUse "$(tp PostToolUse Bash "$tmp/wt/app-wt")"; eq "domains: a worktree outside the roots follows its main" "$out" "craft-ran"
rr PostToolUse "$(bashp "cd '$cr' && ls" "$dr" | jq -c '.hook_event_name="PostToolUse"')"; eq "domains: Bash cd into craft from a dfwsc cwd runs the craft child and the cwd's dfwsc child" "$(jqo '.hookSpecificOutput.additionalContext')" "$(printf '[who] craft-ran\n[who] dfwsc-ran')"
rm -rf "$tmp/gone-cwd"; rr PostToolUse "$(tp PostToolUse Bash "$tmp/gone-cwd")"; eq "domains: a deleted cwd runs nothing, exit 0" "$out|$rc" "|0"

# matcher filtering
clearchildren
mkchild craft PostToolUse m-bash <<'X'
#!/usr/bin/env bash
# matcher: Bash
cat >/dev/null; echo bash
X
mkchild craft PostToolUse m-edit <<'X'
#!/usr/bin/env bash
# matcher: Edit|Write
cat >/dev/null; echo editwrite
X
mkchild craft PostToolUse m-partial <<'X'
#!/usr/bin/env bash
# matcher: Bas
cat >/dev/null; echo partial
X
rr PostToolUse "$(tp PostToolUse Bash "$cr")"; eq "matcher: Bash payload runs only the Bash child (full match, no partial)" "$out" "bash"
rr PostToolUse "$(tp PostToolUse Write "$cr")"; eq "matcher: alternation matches Write" "$out" "editwrite"
rr PostToolUse "$(tp PostToolUse Read "$cr")"; eq "matcher: no child matches Read" "$out" ""
clearchildren
mkchild craft Stop nomatcher <<'X'
#!/usr/bin/env bash
# matcher: NeverMatches
cat >/dev/null; echo stop-ran
X
rr Stop "$(jq -nc --arg d "$cr" '{hook_event_name:"Stop",cwd:$d}')"; eq "matcher: ignored on a non-tool event" "$out" "stop-ran"

# swallow-errors
clearchildren
mkchild craft PostToolUse sw <<'X'
#!/usr/bin/env bash
# swallow-errors
cat >/dev/null; echo kept; echo noise >&2; exit 1
X
rr PostToolUse "$(tp PostToolUse Bash "$cr")"
[ "$rc" -eq 0 ] && [ "$out" = kept ] && [ -z "$err" ] && ok "swallow-errors: single child, exit 1 becomes 0, stderr dropped, stdout kept" || bad "swallow single" "rc=$rc out=$out err=$err"
clearchildren
mkchild craft PostToolUse sw2 <<'X'
#!/usr/bin/env bash
# swallow-errors
cat >/dev/null; echo '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"A"}}'; echo noise >&2; exit 2
X
mkchild craft PostToolUse sw3 <<'X'
#!/usr/bin/env bash
cat >/dev/null; echo '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"B"}}'
X
rr PostToolUse "$(tp PostToolUse Bash "$cr")"
[ "$rc" -eq 0 ] && [ -z "$err" ] && [ "$(jqo '.hookSpecificOutput.additionalContext')" = "$(printf '[sw2] A\n[sw3] B')" ] && ok "swallow-errors: with two children, exit 2 becomes 0 and its stderr is dropped" || bad "swallow multi" "rc=$rc out=$out err=$err"
clearchildren
mkchild craft PostToolUse noswallow <<'X'
#!/usr/bin/env bash
cat >/dev/null; echo bad >&2; exit 1
X
rr PostToolUse "$(tp PostToolUse Bash "$cr")"
[ "$rc" -eq 1 ] && [ "$err" = bad ] && ok "no swallow-errors: single child exit 1 stays exit 1 with its stderr" || bad "no swallow" "rc=$rc err=$err"

# parallel run
clearchildren
for n in p1 p2 p3; do mkchild craft PostToolUse $n <<'X'
#!/usr/bin/env bash
cat >/dev/null; sleep 2; echo done
X
done
t0="$(now_ms)"; rr PostToolUse "$(tp PostToolUse Bash "$cr")"; t1="$(now_ms)"
el=$((t1 - t0)); [ "$el" -ge 1900 ] && [ "$el" -lt 4500 ] && ok "parallel: three 2 s children take about 2 s, not 6 s (${el} ms)" || bad "parallel timing" "${el} ms"
eq "parallel: all three outputs are merged" "$(jqo '.hookSpecificOutput.additionalContext' | grep -c done)" "3"

# timeout kills the process group, others still merge
clearchildren
mkchild craft PostToolUse a-slow <<EOF
#!/usr/bin/env bash
# timeout: 1
cat >/dev/null
sleep 30 &
echo \$! >"$tmp/gc.pid"
echo '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"SLOW-SHOULD-BE-DISCARDED"}}'
sleep 30
EOF
mkchild craft PostToolUse b-fast <<'X'
#!/usr/bin/env bash
cat >/dev/null; echo '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"FAST"}}'
X
t0="$(now_ms)"; rr PostToolUse "$(tp PostToolUse Bash "$cr")" --budget 10; t1="$(now_ms)"
gp="$(cat "$tmp/gc.pid" 2>/dev/null)"
if [ -n "$gp" ] && ! kill -0 "$gp" 2>/dev/null; then ok "timeout: the grandchild in the child's process group is gone"; else bad "timeout: grandchild still alive" "pid=$gp"; [ -n "$gp" ] && kill "$gp" 2>/dev/null; fi
eq "timeout: the surviving child still merges" "$(jqo '.hookSpecificOutput.additionalContext')" "[b-fast] FAST"
grep -q SLOW-SHOULD <<<"$out" && bad "timeout: timed-out child output is discarded" "$out" || ok "timeout: timed-out child output is discarded"
[ $((t1 - t0)) -lt 6000 ] && ok "timeout: the router returns after about the child timeout ($((t1 - t0)) ms)" || bad "timeout duration" "$((t1 - t0)) ms"
[ -s "$logf" ] && grep -q 'timeout' "$logf" && ok "timeout: logged" || bad "timeout: logged" "$(cat "$logf" 2>/dev/null)"
# a header timeout above the budget is capped at budget-2
clearchildren
mkchild craft PostToolUse cap <<'X'
#!/usr/bin/env bash
# timeout: 50
cat >/dev/null; sleep 20; echo late
X
mkchild craft PostToolUse cap2 <<'X'
#!/usr/bin/env bash
cat >/dev/null; echo '{}'
X
t0="$(now_ms)"; rr PostToolUse "$(tp PostToolUse Bash "$cr")" --budget 5; t1="$(now_ms)"
[ $((t1 - t0)) -lt 5500 ] && ok "timeout: a header timeout above the budget is capped at budget-2 ($((t1 - t0)) ms)" || bad "timeout cap" "$((t1 - t0)) ms"

# payload-regex: checked on the raw stdin before any resolver or git work
clearchildren
mkchild craft PostToolUse rx <<'X'
#!/usr/bin/env bash
# payload-regex: needle[0-9]+
cat >/dev/null; echo rx-ran
X
rm -f "$tmp/git-called"
out="$(printf '%s' "$(tp PostToolUse Bash "$cr")" | PATH="$tmp/stub:$PATH" bash "$rt" PostToolUse --budget 20 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && [ -z "$out" ] && [ ! -e "$tmp/git-called" ] && ok "payload-regex: no match means no resolver and no git call" || bad "payload-regex fast path" "rc=$rc out=$out called=$(cat "$tmp/git-called" 2>/dev/null)"
rr PostToolUse "$(tp PostToolUse Bash "$cr" | jq -c '.tool_input.command="echo needle42"')"; eq "payload-regex: a match runs the child" "$out" "rx-ran"
rr PostToolUse "$(tp PostToolUse Bash "$dr" | jq -c '.tool_input.command="echo needle42"')"; eq "payload-regex: a match still obeys the domain" "$out" ""

# a stub git that hangs must not push the router past --budget
clearchildren
mkchild craft PostToolUse slowgit <<'X'
#!/usr/bin/env bash
cat >/dev/null; echo ran
X
mkdir -p "$tmp/hang"; printf '#!/bin/sh\nexec sleep 30\n' >"$tmp/hang/git"; chmod +x "$tmp/hang/git"
t0="$(now_ms)"; out="$(printf '%s' "$(tp PostToolUse Bash "$cr")" | PATH="$tmp/hang:$PATH" bash "$rt" PostToolUse --budget 4 2>&1)"; rc=$?; t1="$(now_ms)"
[ "$rc" -eq 0 ] && [ $((t1 - t0)) -lt 4000 ] && ok "budget: a hanging git is cut off, the router ends inside --budget 4 ($((t1 - t0)) ms)" || bad "budget with hanging git" "rc=$rc ${t1}-${t0} out=$out"

# header timeout is enforced for a single non-swallow child too
clearchildren; rm -f "$tmp/gc2.pid"
mkchild craft PostToolUse single-slow <<EOF
#!/usr/bin/env bash
# timeout: 1
cat >/dev/null
sleep 30 &
echo \$! >"$tmp/gc2.pid"
echo partial
sleep 30
EOF
t0="$(now_ms)"; rr PostToolUse "$(tp PostToolUse Bash "$cr")" --budget 20; t1="$(now_ms)"
gp="$(cat "$tmp/gc2.pid" 2>/dev/null)"
[ "$rc" -eq 0 ] && [ $((t1 - t0)) -lt 5000 ] && [ -n "$gp" ] && ! kill -0 "$gp" 2>/dev/null && ok "single child: the timeout header is enforced and the process group is killed ($((t1 - t0)) ms)" || { bad "single child timeout" "rc=$rc $((t1 - t0)) ms pid=$gp"; [ -n "$gp" ] && kill "$gp" 2>/dev/null; }

# log size cap and the daily off line (shell side)
rm -f "$logf" "$logf.1" "$logf.off-day"; mkdir -p "$(dirname "$logf")"; head -c 300000 /dev/zero | tr '\0' 'x' >"$logf"
printf '%s' "$(tp PostToolUse Bash "$cr")" | CLAUDE_HOOK_ROUTER=off bash "$rt" PostToolUse --budget 20 >/dev/null 2>&1
[ -s "$logf.1" ] && [ "$(stat -c %s "$logf")" -lt 1000 ] && ok "log: the shell side rotates the log at 256 KB" || bad "shell log rotation" "$(stat -c %s "$logf" 2>/dev/null)"
for i in 1 2 3; do printf '%s' "$(tp PostToolUse Bash "$cr")" | CLAUDE_HOOK_ROUTER=off bash "$rt" PostToolUse --budget 20 >/dev/null 2>&1; done
eq "log: the off state is logged once per day" "$(grep -c 'router off' "$logf")" "1"

# ---------- merge table ----------
jc() {  # DOMAIN EVENT NAME RC STDOUT [STDERR]
  { printf '#!/usr/bin/env bash\ncat >/dev/null\nprintf %%s %q\n' "$5"
    [ -n "${6:-}" ] && printf 'printf %%s %q >&2\n' "$6"
    printf 'exit %s\n' "$4"; } | mkchild "$1" "$2" "$3"
}
mp() { rr "$1" "$(jq -nc --arg e "$1" --arg t "${2:-Bash}" --arg d "$cr" '{hook_event_name:$e,tool_name:$t,cwd:$d,tool_input:{command:"ls"}}')"; }
ev=PostToolUse; clearchildren
jc craft $ev c1 0 '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"one"}}'
jc craft $ev c2 0 '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"two"}}'
mp $ev; eq "merge: additionalContext values are all kept, prefixed by child name" "$(jqo '.hookSpecificOutput.additionalContext')" "$(printf '[c1] one\n[c2] two')"
eq "merge: hookEventName is set" "$(jqo '.hookSpecificOutput.hookEventName')" "PostToolUse"
for e in UserPromptSubmit SessionStart PostToolUse PostToolUseFailure; do
  clearchildren; jc craft $e t1 0 'hello'; jc craft $e t2 0 'world'
  mp $e; eq "merge: plain stdout folds into additionalContext on $e" "$(jqo '.hookSpecificOutput.additionalContext')" "$(printf '[t1] hello\n[t2] world')"
done
for e in Stop SubagentStop PreCompact SubagentStart PreToolUse; do
  clearchildren; jc craft $e t1 0 'hello'; jc craft $e t2 0 'world'
  mp $e; eq "merge: plain stdout is dropped on $e" "$out|$rc" "|0"
done
clearchildren; jc craft $ev j1 0 '[1,2]'; jc craft $ev j2 0 'x'
mp $ev; eq "merge: a JSON array is plain text, not an object" "$(jqo '.hookSpecificOutput.additionalContext')" "$(printf '[j1] [1,2]\n[j2] x')"
clearchildren; jc craft $ev j1 0 '{"decision":"block","reason":"r"} trailing'; jc craft $ev j2 0 'x'
mp $ev; eq "merge: not a single JSON object counts as plain text" "$(jqo '.decision // "none"')" "none"

# PreToolUse decisions
ev=PreToolUse
pd() { jc craft $ev $1 0 "{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"permissionDecision\":\"$2\",\"permissionDecisionReason\":\"$3\"}}"; }
clearchildren; pd a allow ra; pd b ask rb; pd c deny rc; pd d defer rd
mp $ev; eq "merge PreToolUse: deny beats defer, ask and allow" "$(jqo '.hookSpecificOutput.permissionDecision')" "deny"
eq "merge PreToolUse: reason is that of the winning level only" "$(jqo '.hookSpecificOutput.permissionDecisionReason')" "rc"
clearchildren; pd a allow ra; pd b ask rb; pd d defer rd
mp $ev; eq "merge PreToolUse: defer beats ask and allow" "$(jqo '.hookSpecificOutput.permissionDecision')" "defer"
clearchildren; pd a allow ra; pd b ask rb
mp $ev; eq "merge PreToolUse: ask beats allow" "$(jqo '.hookSpecificOutput.permissionDecision')" "ask"
clearchildren; pd a allow ra; pd b allow rb
mp $ev; eq "merge PreToolUse: allow reasons are joined" "$(jqo '.hookSpecificOutput.permissionDecisionReason')" "$(printf 'ra\nrb')"
clearchildren; jc craft $ev a 0 '{"decision":"approve","reason":"ok"}'; jc craft $ev b 0 '{"decision":"block","reason":"nope"}'
mp $ev; eq "merge PreToolUse: legacy block maps to deny" "$(jqo '.hookSpecificOutput.permissionDecision')" "deny"
eq "merge PreToolUse: legacy block reason kept" "$(jqo '.hookSpecificOutput.permissionDecisionReason')" "nope"
clearchildren; jc craft $ev a 0 '{"decision":"approve","reason":"ok"}'; jc craft $ev b 0 '{}'
mp $ev; eq "merge PreToolUse: legacy approve maps to allow" "$(jqo '.hookSpecificOutput.permissionDecision')" "allow"
# updatedInput
ui() { jc craft $ev $1 0 "{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"permissionDecision\":\"$2\",\"updatedInput\":$3}}"; }
clearchildren; ui a allow '{"command":"x"}'; jc craft $ev b 0 '{}'
mp $ev; eq "merge updatedInput: exactly one provider is kept" "$(jqo '.hookSpecificOutput.updatedInput.command')" "x"
clearchildren; ui a allow '{"command":"x"}'; pd b deny nope
mp $ev; eq "merge updatedInput: dropped when the final decision is deny" "$(jqo '.hookSpecificOutput.updatedInput // "none"')" "none"
clearchildren; ui a allow '{"command":"x"}'; ui b allow '{"command":"y"}'
mp $ev; eq "merge updatedInput: two differing values deny" "$(jqo '.hookSpecificOutput.permissionDecision')" "deny"
grep -qi 'conflict' <<<"$(jqo '.hookSpecificOutput.permissionDecisionReason')" && ok "merge updatedInput: conflict reason is given" || bad "merge updatedInput conflict reason" "$out"
# block
for e in Stop SubagentStop PostToolUse UserPromptSubmit PreCompact; do
  clearchildren; jc craft $e a 0 '{"decision":"block","reason":"R1"}'; jc craft $e b 0 '{}'; jc craft $e c 0 '{"decision":"block","reason":"R2"}'
  mp $e; eq "merge: any block means block, reasons joined ($e)" "$(jqo '.decision'):$(jqo '.reason' | tr '\n' ',')" "block:R1,R2,"
done
# continue false, systemMessage, suppressOutput
ev=Stop; clearchildren; jc craft $ev a 0 '{"continue":false,"stopReason":"S1"}'; jc craft $ev b 0 '{"systemMessage":"M1"}'; jc craft $ev c 0 '{"continue":false,"stopReason":"S2","systemMessage":"M2"}'
mp $ev; eq "merge: continue false from any child wins" "$(jqo '.continue')" "false"
eq "merge: stopReasons joined" "$(jqo '.stopReason')" "$(printf 'S1\nS2')"
eq "merge: systemMessages joined" "$(jqo '.systemMessage')" "$(printf 'M1\nM2')"
clearchildren; jc craft $ev a 0 '{"suppressOutput":true,"systemMessage":"x"}'; jc craft $ev b 0 '{"suppressOutput":true}'
mp $ev; eq "merge: suppressOutput true when every emitting child set it" "$(jqo '.suppressOutput')" "true"
clearchildren; jc craft $ev a 0 '{"suppressOutput":true,"systemMessage":"x"}'; jc craft $ev b 0 '{"systemMessage":"y"}'
mp $ev; eq "merge: suppressOutput absent when one emitting child did not set it" "$(jqo '.suppressOutput // "none"')" "none"
clearchildren; jc craft $ev a 0 ''; jc craft $ev b 0 ''
mp $ev; eq "merge: nothing emitted means empty stdout, exit 0" "$out|$rc" "|0"
# exit codes
clearchildren; jc craft $ev a 2 '' 'blocked by a'; jc craft $ev b 0 '{"systemMessage":"from b"}'
mp $ev; eq "merge: exit 2 from one child makes the router exit 2" "$rc" "2"
eq "merge: stderr is the exit-2 child's stderr" "$err" "blocked by a"
eq "merge: JSON from another child is still printed with exit 2" "$(jqo '.systemMessage')" "from b"
clearchildren; jc craft $ev a 2 '' 'ea'; jc craft $ev b 2 '' 'eb'; jc craft $ev c 0 ''
mp $ev; eq "merge: stderr of several exit-2 children is joined" "$err" "$(printf 'ea\neb')"
clearchildren; jc craft $ev a 1 '{"decision":"block","reason":"ignored"}' 'oops'; jc craft $ev b 0 '{"systemMessage":"ok"}'
mp $ev; [ "$rc" -eq 0 ] && [ -z "$err" ] && [ "$(jqo '.decision // "none"')" = none ] && [ "$(jqo '.systemMessage')" = ok ] && ok "merge: a child exiting 1 is a non-blocking error, its output ignored, exit 0" || bad "merge exit 1 child" "rc=$rc out=$out err=$err"
grep -q 'exit 1' "$logf" && ok "merge: the exit-1 child is logged" || bad "merge: exit-1 child logged"
clearchildren; jc craft $ev a 2 '{"decision":"block","reason":"R"}' 'why'; jc craft $ev b 0 ''
mp $ev; eq "merge: JSON of an exit-2 child is read too" "$rc:$(jqo '.decision')" "2:block"
clearchildren; jc craft PostToolUse a 2 'plain text from an exit 2' 'e'; jc craft PostToolUse b 0 ''
mp PostToolUse; eq "merge: plain stdout of an exit-2 child is ignored" "$rc:$out" "2:"

# Malformed fields must not erase valid sibling decisions, context or exit 2.
for invalid in '[]' '{}' '[1]' '{"unexpected":"object"}' 'true' '7' 'null'; do
  for field in permissionDecision decision permissionDecisionReason reason stopReason; do
    case "$field" in
      permissionDecision|decision|permissionDecisionReason) ev=PreToolUse ;;
      *) ev=Stop ;;
    esac
    case "$field" in
      permissionDecision) malformed="{\"hookSpecificOutput\":{\"permissionDecision\":$invalid}}" ;;
      decision) malformed="{\"decision\":$invalid}" ;;
      permissionDecisionReason) malformed="{\"hookSpecificOutput\":{\"permissionDecision\":\"deny\",\"permissionDecisionReason\":$invalid}}" ;;
      reason) malformed="{\"decision\":\"block\",\"reason\":$invalid}" ;;
      stopReason) malformed="{\"continue\":false,\"stopReason\":$invalid}" ;;
    esac
    clearchildren
    jc craft "$ev" a-valid 2 '{"decision":"block","reason":"valid reason","continue":false,"stopReason":"valid stop","hookSpecificOutput":{"additionalContext":"valid context"}}' 'valid stderr'
    jc craft "$ev" b-malformed 0 "$malformed"
    : >"$logf"; mp "$ev"
    if [ "$ev" = PreToolUse ]; then
      kept="$(jqo '.hookSpecificOutput.permissionDecision + ":" + .hookSpecificOutput.permissionDecisionReason')"
      expected="deny:valid reason"
    else
      kept="$(jqo '.decision + ":" + .reason')"
      expected="block:valid reason"
    fi
    [ "$rc" -eq 2 ] && [ "$err" = 'valid stderr' ] && [ "$kept" = "$expected" ] \
      && [ "$(jqo '.continue')" = false ] && [ "$(jqo '.stopReason')" = 'valid stop' ] \
      && [ "$(jqo '.hookSpecificOutput.additionalContext')" = '[a-valid] valid context' ] \
      && grep -Fq "invalid $field from b-malformed" "$logf" \
      && ok "merge: malformed $field=$invalid preserves siblings and exit 2" \
      || bad "merge malformed $field=$invalid" "rc=$rc out=$out err=$err"
  done
done

# unknown hookSpecificOutput fields
clearchildren; jc craft PostToolUse a 0 '{"hookSpecificOutput":{"hookEventName":"PostToolUse","updatedMCPToolOutput":"X"}}'; jc craft PostToolUse b 0 '{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"c"}}'
mp PostToolUse; eq "merge: an unknown field set by exactly one child is passed through" "$(jqo '.hookSpecificOutput.updatedMCPToolOutput')" "X"
eq "merge: the other child's context is still merged" "$(jqo '.hookSpecificOutput.additionalContext')" "[b] c"
clearchildren; jc craft PostToolUse a 0 '{"hookSpecificOutput":{"hookEventName":"PostToolUse","sessionTitle":"first"}}'; jc craft PostToolUse b 0 '{"hookSpecificOutput":{"hookEventName":"PostToolUse","sessionTitle":"second"}}'
: >"$logf"; mp PostToolUse; eq "merge: a conflicting unknown field keeps the first child's value" "$(jqo '.hookSpecificOutput.sessionTitle')" "first"
grep -q 'conflicting hookSpecificOutput.sessionTitle' "$logf" && ok "merge: the conflict is logged" || bad "merge conflict logged" "$(cat "$logf")"

# ---------- off switch ----------
clearchildren; mkchild craft PostToolUse offc <<'X'
#!/usr/bin/env bash
cat >/dev/null; echo ran
X
rm -f "$logf.off-day"; : >"$logf"; printf '%s' "$(tp PostToolUse Bash "$cr")" | CLAUDE_HOOK_ROUTER=off bash "$rt" PostToolUse --budget 20 >"$tmp/o" 2>&1; rc=$?
[ "$rc" -eq 0 ] && [ ! -s "$tmp/o" ] && grep -q 'off' "$logf" && ok "off switch: CLAUDE_HOOK_ROUTER=off runs nothing and logs it" || bad "off env" "rc=$rc out=$(cat "$tmp/o") log=$(cat "$logf")"
touch "$HOME/.claude/hook-router.off"
rr PostToolUse "$(tp PostToolUse Bash "$cr")"; eq "off switch: a fresh off-file runs nothing" "$out|$rc" "|0"
touch -d '2 days ago' "$HOME/.claude/hook-router.off"
rr PostToolUse "$(tp PostToolUse Bash "$cr")"; eq "off switch: an expired off-file is ignored" "$out" "ran"
rm -f "$HOME/.claude/hook-router.off"

# ---------- faults ----------
: >"$logf"
rr PostToolUse 'this is not json'; [ "$rc" -eq 0 ] && [ -z "$out" ] && grep -q 'bad stdin' "$logf" && ok "fault: bad stdin exits 0 and logs" || bad "fault bad stdin" "rc=$rc log=$(cat "$logf")"
: >"$logf"
out="$(printf '%s' '{}' | bash "$rt" 2>&1)"; rc=$?; [ "$rc" -eq 0 ] && grep -q 'bad arguments' "$logf" && ok "fault: missing event argument exits 0 and logs" || bad "fault no args" "rc=$rc"
: >"$logf"
mkdir -p "$tmp/nopy"; for t in cat dirname readlink date mkdir; do ln -sf "$(command -v $t)" "$tmp/nopy/$t"; done
out="$(printf '%s' "$(tp PostToolUse Bash "$cr")" | PATH="$tmp/nopy" "$(command -v bash)" "$rt" PostToolUse --budget 20 2>&1)"; rc=$?
[ "$rc" -eq 0 ] && [ -z "$out" ] && grep -q 'python3 missing' "$logf" && ok "fault: python3 missing exits 0 and logs" || bad "fault no python" "rc=$rc out=$out log=$(cat "$logf")"
clearchildren; mkchild craft PostToolUse broken <<'X'
#!/nonexistent/interp
X
mkchild craft PostToolUse fine <<'X'
#!/usr/bin/env bash
cat >/dev/null; echo '{"systemMessage":"fine"}'
X
rr PostToolUse "$(tp PostToolUse Bash "$cr")"; [ "$rc" -eq 0 ] && [ "$(jqo '.systemMessage')" = fine ] && ok "fault: a child that cannot start does not stop the others" || bad "fault unstartable child" "rc=$rc out=$out"
clearchildren; mkchild craft PostToolUse _helper <<'X'
#!/usr/bin/env bash
echo should-not-run
X
printf '#!/usr/bin/env bash\necho dot\n' >"$iso/domains/craft/PostToolUse/.hidden"; chmod +x "$iso/domains/craft/PostToolUse/.hidden"
printf '#!/usr/bin/env bash\necho notexec\n' >"$iso/domains/craft/PostToolUse/noexec"
rr PostToolUse "$(tp PostToolUse Bash "$cr")"; eq "children: leading _ or ., and non-executable files are skipped" "$out" ""

# ---------- the moved reminder, through the real router ----------
rrr="$hooks/hook-router.sh"
mkrepo "$HOME/craftDigital/craft-push" feat/x git@github.com:acme/widgets.git; git -C "$HOME/craftDigital/craft-push" config branch.feat/x.brain-task 4821
mkrepo "$HOME/dfwsc/dfw-push" feat/x git@github.com:acme/widgets.git; git -C "$HOME/dfwsc/dfw-push" config branch.feat/x.brain-task 4821
pp() { jq -nc --arg d "$1" '{hook_event_name:"PostToolUse",tool_name:"Bash",cwd:$d,tool_input:{command:"git push origin feat/x"},tool_response:{stdout:"",stderr:"",interrupted:false}}'; }
out="$(printf '%s' "$(pp "$HOME/craftDigital/craft-push")" | bash "$rrr" PostToolUse --budget 60 2>&1)"; rc=$?
grep -qF 'Brain task 4821' <<<"$(jq -r '.hookSpecificOutput.additionalContext // empty' <<<"$out" 2>/dev/null)" && [ "$rc" -eq 0 ] && ok "moved reminder: fires through the router in a craft repo" || bad "moved reminder craft" "rc=$rc out=$out"
out="$(printf '%s' "$(pp "$HOME/dfwsc/dfw-push")" | bash "$rrr" PostToolUse --budget 60 2>&1)"; rc=$?
[ -z "$out" ] && [ "$rc" -eq 0 ] && ok "moved reminder: silent through the router in a dfwsc repo" || bad "moved reminder dfwsc" "rc=$rc out=$out"
out="$(printf '%s' "$(pp "$HOME/craftDigital/craft-push" | jq -c '.tool_name="Edit"')" | bash "$rrr" PostToolUse --budget 60 2>&1)"
[ -z "$out" ] && ok "moved reminder: header matcher Bash keeps it off an Edit call" || bad "moved reminder matcher" "$out"
rm -f "$tmp/git-called"
out="$(printf '%s' "$(pp "$HOME/craftDigital/craft-push" | jq -c '.tool_input.command="ls -la"')" | PATH="$tmp/stub:$PATH" bash "$rrr" PostToolUse --budget 60 2>&1)"; rc=$?
[ -z "$out" ] && [ "$rc" -eq 0 ] && [ ! -e "$tmp/git-called" ] && ok "moved reminder: a non-push Bash call starts no git (payload-regex prefilter)" || bad "moved reminder prefilter" "rc=$rc out=$out called=$(cat "$tmp/git-called" 2>/dev/null)"
out="$(printf '%s' "$(pp "$HOME/craftDigital/craft-push" | jq -c '.tool_input.command="gh pr create --fill"')" | bash "$rrr" PostToolUse --budget 60 2>&1)"
grep -q 'PR create' <<<"$out" && ok "moved reminder: the PR-create call passes the prefilter" || bad "moved reminder pr prefilter" "$out"
out="$(printf '%s' "$(pp "$HOME/craftDigital/craft-push")" | bash "$hooks/brain-task-reminder.sh" 2>&1)"; rc=$?
grep -qF 'Brain task 4821' <<<"$out" && [ "$rc" -eq 0 ] \
  && ok "legacy settings: old entry point remains functional" || bad "legacy entry point" "$out"

# Old and new settings may overlap during rollout. Either ordering must leave
# one reminder, one PR marker, and one Stop follow-up.
for order in legacy-first router-first; do
  sid="migration-$order"
  pl="$(pp "$HOME/craftDigital/craft-push" | jq -c --arg s "$sid" \
    '.session_id=$s | .tool_use_id="tool-migration" | .tool_input.command="gh pr create --fill" |
     .tool_response.stdout="https://github.com/acme/widgets/pull/42"')"
  if [ "$order" = legacy-first ]; then
    first="$(printf '%s' "$pl" | bash "$hooks/brain-task-reminder.sh")"
    second="$(printf '%s' "$pl" | bash "$rrr" PostToolUse --budget 60)"
  else
    first="$(printf '%s' "$pl" | bash "$rrr" PostToolUse --budget 60)"
    second="$(printf '%s' "$pl" | bash "$hooks/brain-task-reminder.sh")"
  fi
  grep -q 'PR create' <<<"$first" && [ -z "$second" ] \
    && ok "migration $order: one reminder" || bad "migration $order duplicate reminder" "$first $second"
  count="$(find "$HOME/.cache/claude-hooks" -maxdepth 1 -name "brain-pr-ask-$sid-*.marker" | wc -l)"
  eq "migration $order: one pending PR marker" "$count" "1"
  stop="$(jq -nc --arg s "$sid" '{hook_event_name:"Stop",session_id:$s}')"
  first="$(printf '%s' "$stop" | bash "$hooks/brain-pr-ask-gate.sh")"
  second="$(printf '%s' "$stop" | bash "$hooks/brain-pr-ask-gate.sh")"
  [ "$(jq -r '.decision' <<<"$first")" = block ] && [ -z "$second" ] \
    && ok "migration $order: one Stop follow-up" || bad "migration $order Stop flow" "$first $second"
done

pl="$(pp "$HOME/craftDigital/craft-push" | jq -c '.session_id="router-only" | .tool_use_id="tool-only" |
  .tool_input.command="gh pr create --fill"')"
out="$(printf '%s' "$pl" | bash "$rrr" PostToolUse --budget 60)"
grep -q 'PR create' <<<"$out" && ok "router-only settings still create the reminder" || bad "router-only reminder" "$out"

pl="$(pp "$HOME/craftDigital/craft-push" | jq -c '.session_id="no-url-migration" |
  .tool_use_id="no-url-tool" | .tool_input.command="gh pr create --fill"')"
printf '%s' "$pl" | bash "$hooks/brain-task-reminder.sh" >"$tmp/legacy-reminder"
printf '%s' "$pl" | bash "$rrr" PostToolUse --budget 60 >"$tmp/routed-reminder"
[ -s "$tmp/legacy-reminder" ] && [ ! -s "$tmp/routed-reminder" ] \
  && ok "migration without PR URL still emits once" || bad "no-URL deduplication"
eq "migration without PR URL creates one marker" \
  "$(find "$HOME/.cache/claude-hooks" -maxdepth 1 -name 'brain-pr-ask-no-url-migration-*.marker' | wc -l)" "1"

pl="$(pp "$HOME/craftDigital/craft-push" | jq -c '.session_id="parallel-migration" |
  .tool_use_id="parallel-tool" | .tool_input.command="gh pr create --fill"')"
printf '%s' "$pl" | bash "$hooks/brain-task-reminder.sh" >"$tmp/parallel-legacy" & legacy_pid=$!
printf '%s' "$pl" | bash "$rrr" PostToolUse --budget 60 >"$tmp/parallel-router" & router_pid=$!
wait "$legacy_pid"; wait "$router_pid"
eq "parallel transitional registrations emit one reminder" \
  "$(cat "$tmp/parallel-legacy" "$tmp/parallel-router" | grep -c 'PR create')" "1"
eq "parallel transitional registrations create one marker" \
  "$(find "$HOME/.cache/claude-hooks" -maxdepth 1 -name 'brain-pr-ask-parallel-migration-*.marker' | wc -l)" "1"
[ -x "$hooks/domains/craft/PostToolUse/brain-task-reminder.sh" ] && ok "moved reminder: executable at the new path" || bad "moved reminder path"
[ -z "$(find "$hooks" -name __pycache__ -o -name '*.pyc' | head -1)" ] && ok "no bytecode written next to the hooks" || bad "bytecode written in $hooks"

echo
[ "$fail" -gt 0 ] && [ -s "$logf" ] && { echo "--- router log"; cat "$logf"; }
echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
