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
fake() { printf '%s\n' "$1" > "$src/bin/craft-stack.mjs"; }
canned() { fake "process.stdout.write(JSON.stringify($1));"; }
# run: sets out, rc
run() {
  out="$(jq -n '{hook_event_name:"SessionStart",cwd:"/x"}' | CLAUDE_PROJECT_DIR="$proj" CRAFT_STACK_SRC="$src" CRAFT_UPDATE_CHECK_TIMEOUT=1 bash "$hook" 2>&1)"; rc=$?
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
run; [ "$rc" -eq 0 ] && [ "$(wc -l <<<"$out")" -le 1 ] && ok "garbage output: exit 0, at most one line" || bad "garbage" "rc=$rc out=$out"
fake 'process.exit(3);'
run; [ "$rc" -eq 0 ] && [ "$(wc -l <<<"$out")" -le 1 ] && ok "CLI exits non-zero: exit 0" || bad "nonzero" "rc=$rc out=$out"

rm "$src/bin/craft-stack.mjs"
silent "missing bin/craft-stack.mjs is silent"

for badin in '' 'not json'; do
  out="$(printf '%s' "$badin" | CLAUDE_PROJECT_DIR="$proj" CRAFT_STACK_SRC="$src" bash "$hook" 2>&1)"; rc=$?
  [ "$rc" -eq 0 ] && [ -z "$out" ] && ok "silent on input: ${badin:-<empty>}" || bad "input '$badin'" "rc=$rc out=$out"
done

echo
echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
