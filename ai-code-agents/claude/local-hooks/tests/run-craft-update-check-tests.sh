#!/usr/bin/env bash
# Payload-driven tests for craft-stack-update-check.sh. Uses a temporary HOME and a
# fake CRAFT_STACK_SRC whose bin/craft-stack.mjs prints canned JSON. All values are fake.
# Usage: local-hooks/tests/run-craft-update-check-tests.sh   (set TMPDIR to pick the temp location)
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
hooks="$(cd "$here/.." && pwd)"
export HOME; HOME="$(mktemp -d)"
trap 'rm -rf "$HOME"' EXIT
unset CRAFT_STACK_SRC CRAFT_UPDATE_CHECK_TIMEOUT CLAUDE_PROJECT_DIR
hook="$hooks/craft-stack-update-check.sh"

pass=0; fail=0
ok() { pass=$((pass + 1)); echo "ok   - $1"; }
bad() { fail=$((fail + 1)); echo "FAIL - $1"; [ -n "${2:-}" ] && echo "       $2"; }

src="$HOME/src"; proj="$HOME/proj"
mkdir -p "$src/bin" "$proj/.craft"
manifest() { printf '{"mode":"%s"}\n' "$1" > "$proj/.craft/install-manifest.json"; }
# fake BODY: the fake CLI's JavaScript body
fake() {
  {
    printf 'import fs from "node:fs";\n'
    printf 'const expectedCwd = %s;\n' "$(jq -Rn --arg p "$proj" '$p')"
    printf 'const probe = %s;\n' "$(jq -Rn --arg p "$HOME/invocation.json" '$p')"
    printf 'const writeMarker = %s;\n' "$(jq -Rn --arg p "$HOME/unexpected-write" '$p')"
    cat <<'JS'
const args = process.argv.slice(2);
fs.writeFileSync(probe, JSON.stringify({args, cwd: process.cwd()}));
if (!args.includes("--dry-run")) fs.writeFileSync(writeMarker, "would apply");
if (JSON.stringify(args) !== JSON.stringify(["update", "--dry-run", "--json"]) ||
    process.cwd() !== expectedCwd) process.exit(9);
JS
    printf '%s\n' "$1"
  } > "$src/bin/craft-stack.mjs"
}
canned() { fake "process.stdout.write(JSON.stringify($1));"; }
# run: sets out, rc
run() {
  out="$(jq -n --arg p "$proj" '{hook_event_name:"SessionStart",cwd:$p}' | CLAUDE_PROJECT_DIR="$proj" CRAFT_STACK_SRC="$src" CRAFT_UPDATE_CHECK_TIMEOUT="${test_timeout:-1}" bash "$hook" 2>&1)"; rc=$?
}
silent() { run; if [ "$rc" -eq 0 ] && [ -z "$out" ]; then ok "$1"; else bad "$1" "rc=$rc out=$out"; fi; }

manifest full
canned '{ok:true,changes:[],conflicts:[],warnings:[]}'
rm "$proj/.craft/install-manifest.json"
silent "no manifest is silent"

manifest activation
canned '{ok:true,changes:[1,2,3],conflicts:[]}'
silent "activation mode is silent"

manifest full
canned '{ok:true,changes:[{p:"a"},{p:"b"},{p:"c"}],conflicts:[],warnings:[]}'
run
if [ "$rc" -eq 0 ] && jq -e '.hookSpecificOutput.hookEventName=="SessionStart" and (.hookSpecificOutput.additionalContext|test("update available")) and (.hookSpecificOutput.additionalContext|test("3 file")) and (.hookSpecificOutput.additionalContext|contains("update"))  and (.systemMessage|test("3 file"))' >/dev/null 2>&1 <<<"$out"; then ok "3 changes: message names 3 files, update command, and shows to user"; else bad "3 changes message" "rc=$rc out=$out"; fi
grep -q "$src/bin/craft-stack.mjs update" <<<"$out" && ok "message carries the apply command" || bad "apply command" "$out"
jq -e --arg p "$proj" '.args == ["update","--dry-run","--json"] and .cwd == $p' "$HOME/invocation.json" >/dev/null \
  && ok "CLI receives the exact dry-run arguments in the project" || bad "CLI invocation"
[ ! -e "$HOME/unexpected-write" ] && ok "no applying invocation occurred" || bad "dry-run flag missing"

canned '{ok:true,changes:[],conflicts:[],warnings:[]}'
silent "0 changes is silent"

canned '{ok:true,changes:[{p:"a"}],conflicts:[{message:"local edit in x.md"}]}'
run
if [ "$rc" -eq 0 ] && jq -e '.hookSpecificOutput.additionalContext|test("refused") and test("local edit in x.md")' >/dev/null 2>&1 <<<"$out"; then ok "conflicts: refused line with first conflict"; else bad "conflicts" "rc=$rc out=$out"; fi

canned '{ok:false,error:"manifest unreadable",changes:[],conflicts:[]}'
run
if [ "$rc" -eq 0 ] && jq -e '.hookSpecificOutput.additionalContext|test("refused") and test("manifest unreadable")' >/dev/null 2>&1 <<<"$out"; then ok "ok false: refused line with error"; else bad "ok false" "rc=$rc out=$out"; fi

fake 'setTimeout(()=>{}, 30000);'
s=$(date +%s); run; e=$(date +%s)
if [ "$rc" -eq 0 ] && [ $((e - s)) -le 4 ] && [ -z "$out" ]; then ok "hanging CLI: exit 0 within the timeout, silent"; else bad "hang" "rc=$rc secs=$((e - s)) out=$out"; fi

fake 'process.stdout.write("not json {{");'
run; [ "$rc" -eq 0 ] && [ -z "$out" ] && ok "garbage output: silent exit 0" || bad "garbage" "rc=$rc out=$out"
fake 'process.exit(3);'
run; [ "$rc" -eq 0 ] && [ -z "$out" ] && ok "CLI exits non-zero without JSON: silent exit 0" || bad "nonzero" "rc=$rc out=$out"

fake 'process.stdout.write(JSON.stringify({ok:false,error:"refused update"})); process.exitCode=3;'
run
[ "$rc" -eq 0 ] && jq -e '.systemMessage | contains("would be refused: refused update")' <<<"$out" >/dev/null 2>&1 \
  && ok "nonzero CLI refusal JSON still produces a notice" || bad "nonzero refusal" "$out"

# Observe timeout arguments without waiting for their real durations.
shim="$HOME/shim"; mkdir -p "$shim"
real_timeout="$(command -v timeout)"
printf '#!/bin/bash\nprintf "%%s\\n" "$*" > "%s"\nexec "%s" 1 true\n' "$HOME/timeout-args" "$real_timeout" > "$shim/timeout"
chmod +x "$shim/timeout"
for value in 0 999999999999999999999 31 invalid; do
  PATH="$shim:$PATH" test_timeout="$value" run
  [ "$(cat "$HOME/timeout-args")" = "-k 1 5 node $src/bin/craft-stack.mjs update --dry-run --json" ] \
    && ok "invalid timeout $value falls back to bounded default" || bad "timeout $value" "$(cat "$HOME/timeout-args")"
done
PATH="$shim:$PATH" test_timeout=30 run
[ "$(cat "$HOME/timeout-args")" = "-k 1 30 node $src/bin/craft-stack.mjs update --dry-run --json" ] \
  && ok "maximum timeout is accepted with kill grace" || bad "maximum timeout"

fake 'process.on("SIGTERM",()=>{}); setInterval(()=>{},1000); setTimeout(()=>process.exit(0),8000);'
s=$(date +%s); run; e=$(date +%s)
[ "$rc" -eq 0 ] && [ -z "$out" ] && [ $((e-s)) -le 5 ] \
  && ok "TERM-resistant CLI is killed within the grace period" || bad "kill grace" "rc=$rc secs=$((e-s)) out=$out"

canned '{ok:true,changes:[1],conflicts:[]}'
out="$(jq -nc --arg p "$proj" '{hook_event_name:"SessionStart",cwd:$p}' | env -u CLAUDE_PROJECT_DIR CRAFT_STACK_SRC="$src" bash "$hook")"; rc=$?
[ "$rc" -eq 0 ] && jq -e '.systemMessage | contains("1 file")' <<<"$out" >/dev/null 2>&1 \
  && ok "payload cwd is used when project environment is absent" || bad "cwd fallback" "$out"

mv "$src" "$HOME/source with spaces"; src="$HOME/source with spaces"
canned '{ok:true,changes:[1],conflicts:[]}'
run
printf -v quoted_cli '%q' "$src/bin/craft-stack.mjs"
jq -er '.systemMessage' <<<"$out" | grep -Fq "node $quoted_cli update" \
  && ok "apply command quotes a source path containing spaces" || bad "quoted apply command" "$out"

nojqtimeout="$HOME/no-timeout"; mkdir -p "$nojqtimeout"
for tool in bash cat jq node; do ln -s "$(command -v "$tool")" "$nojqtimeout/$tool"; done
PATH="$nojqtimeout" run
[ "$rc" -eq 0 ] && [ -z "$out" ] && ok "missing timeout is silent" || bad "missing timeout" "$out"

rm "$src/bin/craft-stack.mjs"
silent "missing bin/craft-stack.mjs is silent"

for badin in '' 'not json'; do
  out="$(printf '%s' "$badin" | CLAUDE_PROJECT_DIR="$proj" CRAFT_STACK_SRC="$src" bash "$hook" 2>&1)"; rc=$?
  [ "$rc" -eq 0 ] && [ -z "$out" ] && ok "silent on input: ${badin:-<empty>}" || bad "input '$badin'" "rc=$rc out=$out"
done

# --- auto-pull of the Craft Stack checkout (local bare origin, no network) ---
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid
gq() { git -c init.defaultBranch=main -c commit.gpgsign=false "$@" >/dev/null 2>&1; }
pull_env() { # builds $HOME/pull/{origin.git,up,co}; co is the checkout, up pushes new commits
  rm -rf "$HOME/pull"; mkdir -p "$HOME/pull"
  gq init --bare "$HOME/pull/origin.git"
  gq clone "$HOME/pull/origin.git" "$HOME/pull/up"
  git -C "$HOME/pull/up" checkout -q -b main 2>/dev/null
  mkdir -p "$HOME/pull/up/bin"; printf 'process.stdout.write(JSON.stringify({ok:true,changes:[1],conflicts:[]}));\n' > "$HOME/pull/up/bin/craft-stack.mjs"; echo one > "$HOME/pull/up/f.txt"
  gq -C "$HOME/pull/up" add -A; gq -C "$HOME/pull/up" commit -m c1; gq -C "$HOME/pull/up" push -u origin main
  git -C "$HOME/pull/origin.git" symbolic-ref HEAD refs/heads/main
  gq clone "$HOME/pull/origin.git" "$HOME/pull/co"
  pushc() { echo "$1" >> "$HOME/pull/up/f.txt"; gq -C "$HOME/pull/up" commit -am "$1"; gq -C "$HOME/pull/up" push origin main; }
}
prun() { # sets out, rc; committed fake CLI prints 1 change so the existing check output is observable
  src="$HOME/pull/co"
  out="$(jq -n --arg p "$proj" '{hook_event_name:"SessionStart",cwd:$p}' | CLAUDE_PROJECT_DIR="$proj" CRAFT_STACK_SRC="$src" CRAFT_UPDATE_CHECK_TIMEOUT=5 bash "$hook" 2>&1)"; rc=$?
}
head_of() { git -C "$HOME/pull/co" rev-parse HEAD; }
manifest full
rm -f "$HOME/.claude/craft-stack-auto-pull.off"; mkdir -p "$HOME/.claude"

pull_env; pushc two; pushc three; before="$(head_of)"
prun
if [ "$rc" -eq 0 ] && [ "$(head_of)" = "$(git -C "$HOME/pull/origin.git" rev-parse main)" ] \
  && jq -e '(.systemMessage|test("Craft Stack updated \\([0-9a-f]{7}\\.\\.[0-9a-f]{7}, 2 commits\\)")) and (.systemMessage|contains("/reload-plugins")) and (.hookSpecificOutput.additionalContext|contains("/reload-plugins")) and (.systemMessage|contains("update available"))' >/dev/null 2>&1 <<<"$out"
then ok "pull (a): behind origin fast-forwards, reload line to user and model, update check still runs"; else bad "pull (a)" "rc=$rc out=$out"; fi

prun
if [ "$rc" -eq 0 ] && ! grep -q "reload-plugins" <<<"$out"; then ok "pull (b): up to date, no reload line"; else bad "pull (b)" "$out"; fi

pull_env; pushg() { echo g > "$HOME/pull/up/g.txt"; gq -C "$HOME/pull/up" add g.txt; gq -C "$HOME/pull/up" commit -m g; gq -C "$HOME/pull/up" push origin main; }
pushg; echo dirty >> "$HOME/pull/co/f.txt"; echo x > "$HOME/pull/co/untracked.txt"; before="$(head_of)"; d="$(cat "$HOME/pull/co/f.txt")"
# upstream touches g.txt, the local edit is in f.txt: git alone would fast-forward, so only the hook's guard stops it
if git -C "$HOME/pull/co" fetch -q origin main && git -C "$HOME/pull/co" merge-base --is-ancestor HEAD origin/main && git -C "$HOME/pull/co" diff --quiet HEAD origin/main -- f.txt; then ok "pull (c) setup: git itself would fast-forward past the local edit"; else bad "pull (c) setup"; fi
prun
if [ "$rc" -eq 0 ] && [ "$(head_of)" = "$before" ] && [ "$(cat "$HOME/pull/co/f.txt")" = "$d" ] && [ ! -e "$HOME/pull/co/g.txt" ] && ! grep -q "reload-plugins" <<<"$out"; then ok "pull (c): tracked change blocks the pull (guard, not git), file untouched"; else bad "pull (c)" "$out"; fi

pull_env; pushc two; git -C "$HOME/pull/co" checkout -q -b feature; before="$(head_of)"
prun
if [ "$rc" -eq 0 ] && [ "$(head_of)" = "$before" ] && ! grep -q "reload-plugins" <<<"$out"; then ok "pull (d): other branch is not pulled"; else bad "pull (d)" "$out"; fi

pull_env; echo local >> "$HOME/pull/co/f.txt"; gq -C "$HOME/pull/co" commit -am local; pushc remote; before="$(head_of)"
prun
if [ "$rc" -eq 0 ] && [ "$(head_of)" = "$before" ] && ! grep -q "reload-plugins" <<<"$out"; then ok "pull (e): diverged leaves the checkout alone, exit 0"; else bad "pull (e)" "rc=$rc out=$out"; fi

pull_env; git -C "$HOME/pull/co" remote set-url origin "$HOME/pull/nonexistent.git"; before="$(head_of)"
prun
if [ "$rc" -eq 0 ] && [ "$(head_of)" = "$before" ] && jq -e '.systemMessage|contains("update available")' >/dev/null 2>&1 <<<"$out"; then ok "pull (f): unreachable origin, exit 0, update check still runs"; else bad "pull (f)" "rc=$rc out=$out"; fi

pull_env; pushc two; before="$(head_of)"; touch "$HOME/.claude/craft-stack-auto-pull.off"
prun
if [ "$rc" -eq 0 ] && [ "$(head_of)" = "$before" ] && ! grep -q "reload-plugins" <<<"$out"; then ok "pull (g): off-file skips the pull"; else bad "pull (g)" "$out"; fi
rm -f "$HOME/.claude/craft-stack-auto-pull.off"

pull_env; pushc two; touch -d '13 hours ago' "$HOME/.claude/craft-stack-auto-pull.off"
prun
if [ "$rc" -eq 0 ] && [ "$(head_of)" = "$(git -C "$HOME/pull/origin.git" rev-parse main)" ] && grep -q "reload-plugins" <<<"$out"; then ok "pull (h): expired off-file (13h) does not skip the pull"; else bad "pull (h)" "rc=$rc out=$out"; fi
rm -f "$HOME/.claude/craft-stack-auto-pull.off"

pull_env; pushc two; git -C "$HOME/pull/co" checkout -q --detach; before="$(head_of)"
prun
if [ "$rc" -eq 0 ] && [ "$(head_of)" = "$before" ] && ! grep -q "reload-plugins" <<<"$out"; then ok "pull (i): detached HEAD is not pulled"; else bad "pull (i)" "rc=$rc out=$out"; fi

pull_env; git -C "$HOME/pull/co" remote set-url origin "ext::sleep 8"; before="$(head_of)"
s=$(date +%s%3N)
GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=protocol.ext.allow GIT_CONFIG_VALUE_0=always prun
e=$(date +%s%3N)
if [ "$rc" -eq 0 ] && [ $((e - s)) -lt 3900 ] && [ "$(head_of)" = "$before" ] && jq -e '.systemMessage|contains("update available")' >/dev/null 2>&1 <<<"$out"; then ok "pull (j): hanging fetch is cut off within 3.9s (3s + 1s grace not exceeded), exit 0, update check still runs"; else bad "pull (j)" "rc=$rc ms=$((e - s)) out=$out"; fi


# the local merge must never run under a kill timeout: record every timeout invocation
pull_env; pushc two; rm -f "$HOME/timeout-log"
printf '#!/bin/bash\nprintf "%%s\\n" "$*" >> "%s"\nexec "%s" "$@"\n' "$HOME/timeout-log" "$real_timeout" > "$shim/timeout"
PATH="$shim:$PATH" prun
if [ "$(head_of)" = "$(git -C "$HOME/pull/origin.git" rev-parse main)" ] && grep -q " fetch " "$HOME/timeout-log" && ! grep -q "merge" "$HOME/timeout-log"; then ok "pull (k): fetch is bounded by timeout, the merge is not"; else bad "pull (k)" "$(cat "$HOME/timeout-log" 2>/dev/null)"; fi

# gtimeout is used when timeout is missing
pull_env; pushc two
gt="$HOME/gt-only"; mkdir -p "$gt"
for tool in bash cat jq node git date stat env sed grep dirname mktemp rm mkdir sleep sh; do p="$(command -v "$tool")" && ln -sf "$p" "$gt/$tool"; done
printf '#!/bin/bash\nexec "%s" "$@"\n' "$real_timeout" > "$gt/gtimeout"; chmod +x "$gt/gtimeout"
PATH="$gt" prun
if [ "$rc" -eq 0 ] && [ "$(head_of)" = "$(git -C "$HOME/pull/origin.git" rev-parse main)" ] && grep -q "reload-plugins" <<<"$out"; then ok "pull (l): gtimeout stands in when timeout is missing"; else bad "pull (l)" "rc=$rc out=$out head=$(head_of)"; fi

# a stale ref lock (as a SIGKILLed fetch can leave): the pull fails safe, silently, and the lock is never deleted
pull_env; pushc two; before="$(head_of)"
lock="$HOME/pull/co/.git/refs/remotes/origin/main.lock"; : > "$lock"
prun
if [ "$rc" -eq 0 ] && [ "$(head_of)" = "$before" ] && [ -e "$lock" ] && ! grep -q "reload-plugins" <<<"$out" && jq -e '.systemMessage|contains("update available")' >/dev/null 2>&1 <<<"$out"; then ok "pull (m): stale ref lock skips the pull, lock kept, exit 0, update check still runs"; else bad "pull (m)" "rc=$rc out=$out"; fi

# BSD/macOS stat: GNU `stat -c` is unavailable, only `stat -f %m` works (stub backed by the real GNU stat)
bsd="$HOME/bsd-stat"; mkdir -p "$bsd"
printf '#!/bin/bash\nfor a in "$@"; do [ "$a" = "-c" ] && exit 1; done\nexec "%s" -L -c %%Y "${@: -1}"\n' "$(command -v stat)" > "$bsd/stat"; chmod +x "$bsd/stat"
pull_env; pushc two; before="$(head_of)"; touch "$HOME/.claude/craft-stack-auto-pull.off"
PATH="$bsd:$PATH" prun
if [ "$rc" -eq 0 ] && [ "$(head_of)" = "$before" ] && ! grep -q "reload-plugins" <<<"$out"; then ok "pull (n): BSD stat fallback reads a fresh off-file, skips the pull"; else bad "pull (n)" "rc=$rc out=$out"; fi
touch -d '13 hours ago' "$HOME/.claude/craft-stack-auto-pull.off"
PATH="$bsd:$PATH" prun
if [ "$rc" -eq 0 ] && [ "$(head_of)" = "$(git -C "$HOME/pull/origin.git" rev-parse main)" ] && grep -q "reload-plugins" <<<"$out"; then ok "pull (o): BSD stat fallback sees an expired off-file, pulls"; else bad "pull (o)" "rc=$rc out=$out"; fi
rm -f "$HOME/.claude/craft-stack-auto-pull.off"

echo
echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
