#!/usr/bin/env bash
# Payload-driven tests for the delegation gate scripts and no-agent-mention.py.
# Runs against the scripts in this repo, never the live copies. Uses a temporary
# HOME so the real ~/.claude/delegate-gate.off is never read or touched.
# Usage: local-hooks/tests/run-tests.sh   (set TMPDIR to pick the temp location)
# Also runs some other suites; SUITES_RUN_SEPARATELY=1 (set by tests/ci/run-all.py) skips them.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
hooks="$(cd "$here/.." && pwd)"
pyhook="$(cd "$hooks/../hooks" && pwd)/no-agent-mention.py"
export HOME; HOME="$(mktemp -d)"
trap 'rm -rf "$HOME"' EXIT
mkdir -p "$HOME/.claude"
unset CLAUDE_DELEGATE_GATE CLAUDE_DELEGATE_GATE_OFF_FILE
off="$HOME/.claude/delegate-gate.off"
scratch="$HOME/scratch"; mkdir -p "$scratch"

pass=0; fail=0
# check NAME EXPECT(deny|allow) SCRIPT-CMD PAYLOAD
check() {
  local name="$1" expect="$2" script="$3" payload="$4" out rc got
  out="$(printf '%s' "$payload" | $script 2>&1)"; rc=$?
  if grep -q '"permissionDecision": *"deny"' <<<"$out"; then got=deny; else got=allow; fi
  if [ "$rc" -eq 0 ] && [ "$got" = "$expect" ]; then
    pass=$((pass + 1)); echo "ok   - $name"
  else
    fail=$((fail + 1)); echo "FAIL - $name (expected $expect, got $got, rc=$rc)"; echo "       output: $out"
  fi
}
gate="bash $hooks/delegate-gate.sh"
model="bash $hooks/require-agent-model.sh"
remind="bash $hooks/delegate-reminder.sh"
mention="python3 $pyhook"

bash_payload() { jq -n --arg c "$1" --arg s "$scratch" '{tool_name:"Bash",scratchpad_dir:$s,tool_input:{command:$c}}'; }
sub_bash_payload() { jq -n --arg c "$1" '{tool_name:"Bash",agent_id:"a1",tool_input:{command:$c}}'; }
edit='{"tool_name":"Edit","tool_input":{"file_path":"/repo/src/x.ts"}}'
agent_nomodel='{"tool_name":"Agent","tool_input":{"subagent_type":"executor","prompt":"x"}}'

# --- Edit/Write behaviour (unchanged) ---
check "Edit in main session denied" deny "$gate" "$edit"
check "Edit in subagent allowed" allow "$gate" '{"agent_id":"a1","tool_name":"Edit","tool_input":{"file_path":"/repo/src/x.ts"}}'
check "Edit into allowlisted .claude path allowed" allow "$gate" "{\"tool_name\":\"Edit\",\"tool_input\":{\"file_path\":\"$HOME/.claude/CLAUDE.md\"}}"

# --- Craft Stack runtime folder stays writable from the main session ---
write_payload() { jq -n --arg p "$1" '{tool_name:"Write",tool_input:{file_path:$p,content:"x"}}'; }
check "Write into .craft/runtime allowed" allow "$gate" "$(write_payload /tmp/x/repo/.craft/runtime/reply.md)"
check "Bash redirect into .craft/runtime allowed" allow "$gate" "$(bash_payload 'echo hi > /tmp/x/repo/.craft/runtime/reply.md')"
check "Write into .craft/other denied" deny "$gate" "$(write_payload /tmp/x/repo/.craft/other/file.md)"
check "Write into .craft/runtime-evil denied" deny "$gate" "$(write_payload /tmp/x/repo/.craft/runtime-evil/a.md)"
check "Bash redirect .craft/runtime/../../src denied" deny "$gate" "$(bash_payload 'echo hi > /tmp/x/repo/.craft/runtime/../../src/a.ts')"
check "Bash redirect into relative .craft/runtime allowed" allow "$gate" "$(bash_payload 'echo hi > .craft/runtime/reply.md')"
check "Bash heredoc into relative .craft/runtime allowed" allow "$gate" "$(bash_payload $'cd /tmp/x/repo && cat > .craft/runtime/reply.md <<\'EOF\'\nhi\nEOF')"
check "Bash redirect into ./.craft/runtime allowed" allow "$gate" "$(bash_payload 'echo hi > ./.craft/runtime/r.md')"
check "Bash redirect into relative .craft/runtime-evil denied" deny "$gate" "$(bash_payload 'echo hi > .craft/runtime-evil/a.md')"
check "Bash redirect relative .craft/runtime/../src denied" deny "$gate" "$(bash_payload 'echo hi > .craft/runtime/../src/a.ts')"
check "Bash redirect into .craft/other denied" deny "$gate" "$(bash_payload 'echo hi > /tmp/x/repo/.craft/other/a.md')"

# --- Bash gate ---
check "Bash ls allowed" allow "$gate" "$(bash_payload 'ls -la')"
check "jq with > in quotes allowed" allow "$gate" "$(bash_payload "jq '.a > 1' f.json")"
check "awk with > in quotes allowed" allow "$gate" "$(bash_payload "awk '\$1 > 5' f.txt")"
check "grep with > in double quotes allowed" allow "$gate" "$(bash_payload 'grep "a > b" f.txt')"
check "redirect to /dev/null with 2>&1 allowed" allow "$gate" "$(bash_payload 'cmd > /dev/null 2>&1')"
check "2>/dev/null allowed" allow "$gate" "$(bash_payload 'cmd 2>/dev/null')"
check ">&2 allowed" allow "$gate" "$(bash_payload 'echo hi >&2')"
check "/dev/stdout allowed" allow "$gate" "$(bash_payload 'echo hi > /dev/stdout')"
check "echo hi > somefile denied" deny "$gate" "$(bash_payload 'echo hi > somefile')"
check "append >> denied" deny "$gate" "$(bash_payload 'echo hi >> notes.txt')"
check "&> denied" deny "$gate" "$(bash_payload 'make &> build.log')"
check "2> file denied" deny "$gate" "$(bash_payload 'make 2> err.log')"
check "tee to file denied" deny "$gate" "$(bash_payload 'echo hi | tee out.txt')"
check "sed -i denied" deny "$gate" "$(bash_payload "sed -i 's/a/b/' f.txt")"
check "perl -pi -e denied" deny "$gate" "$(bash_payload "perl -pi -e 's/a/b/' f.txt")"
check "awk -i inplace denied" deny "$gate" "$(bash_payload "awk -i inplace '{print}' f.txt")"
check "sed without -i allowed" allow "$gate" "$(bash_payload "sed -n 's/a/b/p' f.txt")"
check "redirect into scratchpad allowed" allow "$gate" "$(bash_payload "echo hi > $scratch/out.txt")"
check "redirect into ~/.claude allowed" allow "$gate" "$(bash_payload "echo hi > $HOME/.claude/notes.md")"
check "tee into allowlisted dir allowed" allow "$gate" "$(bash_payload "echo hi | tee $HOME/.claude/x.md")"
check "sed -i on allowlisted file allowed" allow "$gate" "$(bash_payload "sed -i 's/a/b/' $HOME/.claude/x.md")"
check "heredoc-fed script containing > allowed" allow "$gate" "$(bash_payload $'python3 - <<\'EOF\'\nx = 1\nif x > 0:\n    print(x)\nEOF')"
check "redirect after heredoc terminator still denied" deny "$gate" "$(bash_payload $'cat <<EOF > out.txt\nhello\nEOF')"
check "unparseable command allowed" allow "$gate" "$(bash_payload "echo 'unterminated > f")"
check "Bash write in subagent allowed" allow "$gate" "$(sub_bash_payload 'echo hi > somefile')"
if bash "$hooks/delegate-gate.sh" <<<"$(bash_payload 'echo hi > somefile')" | jq -e '.hookSpecificOutput.permissionDecisionReason | test("subagent") and test("delegate-gate.off")' >/dev/null; then
  pass=$((pass + 1)); echo "ok   - Bash denial message names subagent and escape hatch"
else fail=$((fail + 1)); echo "FAIL - Bash denial message"; fi

# --- scanner regressions (mid-word quotes, arithmetic, escapes, comments) ---
for c in "git log --format='%h => %s'" 'git log --pretty="format:%h > %s" | head' 'git commit -m"a > b"' \
  'echo $((3>2))' 'echo $(( 1 > 0 ))' '(( x > y )) && echo y' 'echo a \> b' 'echo hi # > x' \
  "jq --arg q 'a>b' -n '\$q'" 'gh pr list --search "created:>2026-01-01"' \
  "gh pr view 1 --jq '.[] | select(.n > 3)'" 'psql -c "select 1 where 2 > 1"' \
  '[[ $x > $y ]] && echo y' '[[ a > b ]] && echo y' 'echo x >&-' 'echo x 2>&1 | cat'; do
  check "allow: $c" allow "$gate" "$(bash_payload "$c")"
done
check "Bash payload with empty command allowed" allow "$gate" '{"tool_name":"Bash","tool_input":{"command":""}}'
check "Bash payload with no command allowed" allow "$gate" '{"tool_name":"Bash","tool_input":{}}'
for c in 'X=1 tee f' 'echo x >out.txt' 'echo x >"my file.txt"' 'echo x 1>out.txt' 'make &>> build.log' \
  'ls && echo x > out.txt' 'echo "a > b" > out.txt' 'FOO=a BAR=b sed -i s/a/b/ f' 'echo $(echo x > out.txt)' 'echo x >| out.txt'; do
  check "deny: $c" deny "$gate" "$(bash_payload "$c")"
done
touch -d '+2 hours' "$off"
check "future-mtime off-file means gate ON" deny "$gate" "$edit"
rm -f "$off"

# --- keywords, ${...}, normalisation, env/find/backtick/$'' ---
for c in 'if [[ $a > b ]]; then echo; fi' 'while [[ $i > 0 ]]; do break; done' 'echo ${x:->}' 'echo ${x:-a>b}' \
  'echo ${x//a/>}' 'echo ${x/>/b}' 'echo ${x:-"a}b>"}' "echo $HOME/.claude/x > $HOME/.claude/y"; do
  check "allow: $c" allow "$gate" "$(bash_payload "$c")"
done
for c in 'if true; then echo x > f; fi' 'echo ${x} > f' "echo x > $HOME/.claude/../f" 'echo x > ~/.claude/../f' \
  'env X=1 tee f' 'find . -exec sed -i s/a/b/ {} +' 'echo `date > f`' "echo \$'it\\'s' > f"; do
  check "deny: $c" deny "$gate" "$(bash_payload "$c")"
done
check "allow: echo \$'a>b'" allow "$gate" "$(bash_payload "echo \$'a>b'")"
check "allow: backtick without write" allow "$gate" "$(bash_payload 'echo `date`')"

# --- delegate-gate: tests, lint, typecheck and builds are not run by the main session ---
# Probe commands are only strings inside JSON payloads; nothing here executes them.
rm -f "$off"
for c in 'npm test' 'npm run test' 'npm t' 'npm run test:unit' 'npm run test-unit -- --watch' 'npm run build' 'npm run lint' \
  'npm run typecheck' 'npm run type-check' 'npm run check' 'npm run format:check' 'npm run e2e' 'npm run e2e:ui' \
  'npm run build:prod' 'npm --prefix web test' 'npm run --prefix web build' 'npm run-script lint' \
  'pnpm test' 'pnpm run build' 'pnpm build' 'pnpm lint' 'pnpm -C web build' 'pnpm --filter app run test' 'pnpm -r test' \
  'yarn test' 'yarn build' 'yarn run lint' 'yarn --cwd web test' 'yarn workspace app build' \
  'bun test' 'bun run build' 'bun run lint' \
  'npx vitest' 'npx vitest run' 'npx --yes tsc --noEmit' 'npx -y eslint .' 'pnpm exec vitest' 'pnpm dlx tsc' 'pnpm exec -- jest' \
  'yarn tsc' 'bunx vitest' 'bun x jest' 'npm exec tsc' 'npx playwright test' 'npx cypress run' 'npx next build' \
  'vitest' 'jest --ci' 'playwright test' 'cypress run' 'tsc --noEmit' 'tsc -p tsconfig.json' 'eslint src' 'biome check .' 'biome lint' 'biome ci' \
  'prettier --check .' 'next build' 'vite build' 'turbo run build' 'turbo run test' 'turbo build' 'turbo test' 'turbo run lint --filter app' \
  'node --test' 'node --test test/' 'pytest' 'pytest -q tests' 'python -m pytest' 'python3 -m unittest discover' 'python3 -m pytest -x' \
  'ruff check .' 'mypy src' 'cargo test' 'cargo build --release' 'cargo check' 'cargo clippy' 'cargo +nightly test' \
  'go test ./...' 'go build ./...' 'go vet ./...' \
  'make test' 'make build' 'make lint' 'make check' 'make typecheck' 'make -C sub test' 'make -j 4 build' 'just test' 'just build' 'just --justfile x lint' \
  'docker build .' 'docker build -t x .' 'docker buildx build .' 'docker compose build' 'docker compose -f a.yml build' 'docker-compose build' \
  'dbt run' 'dbt build' 'dbt test' 'dbt run --profiles-dir x' \
  'run-checks.sh' './run-checks.sh' '/x/y/run-checks.sh' 'bash /x/run-checks.sh' 'run-tests.sh' 'bash ai-code-agents/claude/local-hooks/tests/run-tests.sh' \
  'cd web && npm test' 'cd web; npm run build' 'git status | npm test' 'CI=1 npm test' 'FOO=1 BAR=2 pnpm build' 'env CI=1 npm test' 'env -i npm test' \
  'time npm test' 'timeout 60 npm test' 'timeout -k 5 60 pytest' 'nice -n 5 make build' 'sudo make test' 'nohup npm run build' 'xargs -n1 npm test' \
  'echo x && (cd a && npm test)' 'if true; then npm test; fi' 'for d in a b; do (cd $d && npm run build); done' 'npm test 2>&1 | tail -20' \
  'npm test > /dev/null' "bash -c 'npm test'" "sh -c 'cd web && npm run build'" "eval 'cargo test'" "env -S 'npm test'" \
  "bash -c \"bash -c 'pytest'\"" 'echo $(npm test)' '! npm test' \
  'bash -x run-checks.sh' 'bash -e /x/run-tests.sh' 'make test-unit' 'make build-prod' 'make lint-staged' 'make test-fixtures-x' 'yarn check:types' 'make check:x' \
  'cargo t' 'cargo b' 'cargo c' 'cargo +nightly t' 'uv run pytest' 'uv run mypy .' 'poetry run mypy .' 'poetry run pytest -q' 'uv run --with x pytest' 'uv run python -m pytest' \
  'python -X dev -m pytest' 'python -W error -m pytest' 'python3 -X importtime -m unittest' 'go -C x test ./...'; do
  check "deny check: $c" deny "$gate" "$(bash_payload "$c")"
  check "subagent allowed: $c" allow "$gate" "$(sub_bash_payload "$c")"
done
for c in 'grep -r "npm test" .' 'echo "npm run build"' 'git log --grep=build' 'git commit -m "fix npm test"' 'git commit -m "run pytest and make build"' \
  'cat package.json' 'ls build' 'cd build' 'gh pr checks' 'gh pr checks 12 --watch' 'gh run view 123' 'gh run list --workflow=build.yml' \
  $'cat <<EOF\nnpm test\nmake build\nEOF' $'git commit -F - <<EOF\nnpm run build\nEOF' 'echo test' 'echo "pytest"' "printf '%s' 'cargo test'" \
  'tsc --version' 'tsc -v' 'tsc --help' 'npm test --help' 'npm test -h' 'pytest --version' 'eslint --version' 'cargo test --help' 'go test -h' 'command -v tsc' 'command -v npm' \
  'npm run dev' 'npm install' 'npm ci' 'npm ls' 'npm run start' 'npm run migrate' 'npm run format' 'pnpm dev' 'pnpm install' 'yarn install' 'yarn dev' 'bun install' 'bun run dev' 'pnpm exec prettier --write .' \
  'npx prisma generate' 'vite' 'next dev' 'turbo run dev' 'prettier --write .' 'ruff format .' 'cargo run' 'cargo fmt' 'go run .' 'go mod tidy' 'make' 'make install' 'make dev' 'just --list' \
  'docker ps' 'docker run --rm x' 'docker compose up' 'docker compose logs build' 'dbt compile' 'dbt docs generate' 'node app.js' 'node -e "1"' 'python script.py' 'python3 -m http.server' 'npx playwright install' \
  'which tsc' 'type pytest' 'ls tests' 'cat run-tests.sh' 'git add run-checks.sh' 'vim run-checks.sh' 'bash other.sh' \
  'pr-wait 12' 'pr-wait --pr 12' 'node /x/craft-stack.mjs packet --reviewed' 'node /x/craft-stack/bin/craft-stack.mjs check-reply draft.md' \
  'node /x/craft-stack.mjs run start --check "npm test"' 'craft-stack run finish' 'craft-stack check-reply reply.md --session s1' 'node bin/craft-stack.mjs run verify' \
  'bash -n run-checks.sh' 'sh -n /x/run-tests.sh' 'bash -n -x run-checks.sh' 'make check-env' 'yarn check-updates' 'make test-data' 'make test-fixtures' 'make test-env' 'uv run python app.py' 'poetry run python app.py' 'uv pip install x' 'uv sync' \
  'echo done # npm test' 'npm run dev &' "echo 'bash -c \"npm test\"'" 'echo $((1>0))'; do
  check "allow check: $c" allow "$gate" "$(bash_payload "$c")"
done
check "check: unparseable command allowed" allow "$gate" "$(bash_payload "npm test 'unterminated")"
check "check denial names check agent, haiku and escape hatch" deny "$gate" "$(bash_payload 'npm test')"
if bash "$hooks/delegate-gate.sh" <<<"$(bash_payload 'npm test')" | jq -e '.hookSpecificOutput.permissionDecisionReason | test("check agent") and test("haiku") and test("executor") and test("delegate-gate.off") and test("CLAUDE_DELEGATE_GATE=off") and test("npm test")' >/dev/null; then
  pass=$((pass + 1)); echo "ok   - check denial message wording"
else fail=$((fail + 1)); echo "FAIL - check denial message wording"; fi
touch "$off"
check "check: off-file disables the rule" allow "$gate" "$(bash_payload 'npm test')"
rm -f "$off"
check "check: CLAUDE_DELEGATE_GATE=off disables the rule" allow "env CLAUDE_DELEGATE_GATE=off $gate" "$(bash_payload 'pnpm build')"
check "check: write check still denies alongside" deny "$gate" "$(bash_payload 'npm test > out.log')"
iso="$(mktemp -d)"; cp "$hooks/delegate-gate.sh" "$hooks/_gate-common.sh" "$hooks/_bash-write-check.py" "$hooks/_bash-checks-check.py" "$iso/" 2>/dev/null
check "check: no walker: plain command still denied" deny "bash $iso/delegate-gate.sh" "$(bash_payload 'npm test')"
check "check: no walker: body not scanned (allowed)" allow "bash $iso/delegate-gate.sh" "$(bash_payload "bash -c 'npm test'")"
rm -rf "$iso"

# --- delegate-reminder text (gate on) ---
rem_out="$(echo '{}' | $remind)"; rem_rc=$?
rem_ck() { if eval "$2"; then pass=$((pass + 1)); echo "ok   - reminder: $1"; else fail=$((fail + 1)); echo "FAIL - reminder: $1: $rem_out"; fi; }
rem_ck "exit 0" '[ "$rem_rc" -eq 0 ]'
rem_ck "names the no-polling rule" 'grep -qF "Never poll CI with sleep loops or a waiting subagent" <<<"$rem_out"'
rem_ck "names pr-wait on PATH and no file redirects" 'grep -qF "pr-wait (if it is on PATH)" <<<"$rem_out" && grep -qF "no file redirects" <<<"$rem_out"'
rem_ck "starts with Delegation mode" '[[ "$rem_out" == "Delegation mode"* ]]'
rem_first="$(printf '%s\n' "$rem_out" | head -n 1)"
rem_ck "first line ends with the main-thread sentence" '[[ "$rem_first" == *"The main thread plans, coordinates, reviews, and talks to JC." ]]'
rem_ck "is the delegation line plus the model-reason line" '[ "$(printf "%s\n" "$rem_out" | wc -l)" -eq 2 ]'
rem_ck "last line is the model-reason reminder" '[ "$(printf "%s\n" "$rem_out" | tail -n 1)" = "Any model above haiku needs a line in the prompt starting \"Model reason:\" saying why haiku would not do; without it the call is denied." ]'
# --- require-agent-model: model reason line ---
mp() { jq -n --arg m "$1" --arg p "$2" --arg t "${3:-executor}" '{tool_name:"Agent",tool_input:({subagent_type:$t,prompt:$p} + (if $m == "" then {} else {model:$m} end))}'; }
good_reason='Model reason: multi-file change with a race to debug, haiku would likely miss it'
check "model: haiku, no reason, allowed" allow "$model" "$(mp haiku 'find the file')"
check "model: full haiku ID, no reason, allowed" allow "$model" "$(mp claude-haiku-4-5-20251001 'find the file')"
check "model: HAIKU upper case, allowed" allow "$model" "$(mp HAIKU 'x')"
check "model: sonnet without reason denied" deny "$model" "$(mp sonnet 'do the thing')"
check "model: sonnet with reason allowed" allow "$model" "$(mp sonnet "$good_reason")"
check "model: opus without reason denied" deny "$model" "$(mp opus 'design it')"
check "model: opus with reason allowed" allow "$model" "$(mp opus "$good_reason")"
check "model: inherit without reason denied" deny "$model" "$(mp inherit 'x')"
check "model: unknown name without reason denied" deny "$model" "$(mp fable 'x')"
check "model: full sonnet ID without reason denied" deny "$model" "$(mp claude-sonnet-4-5 'x')"
check "reason: lower case label allowed" allow "$model" "$(mp sonnet 'model reason: needs a judgment call across three modules')"
check "reason: indented list marker allowed" allow "$model" "$(mp sonnet '  - Model reason: needs a judgment call across three modules')"
check "reason: markdown bold allowed" allow "$model" "$(mp sonnet '**Model reason:** needs a judgment call across three modules')"
check "reason: bold with colon outside allowed" allow "$model" "$(mp sonnet '**Model reason**: needs a judgment call across three modules')"
check "reason: line in the middle of a multi-line prompt allowed" allow "$model" "$(mp sonnet $'Goal: fix it\n\nModel reason: needs a judgment call across three modules\n\nDone when: tests pass')"
check "reason: label with empty text denied" deny "$model" "$(mp sonnet $'Model reason:\nDone when: x')"
check "reason: three words denied" deny "$model" "$(mp sonnet 'Model reason: harder than it')"
check "reason: placeholder <why> denied" deny "$model" "$(mp sonnet 'Model reason: <why>')"
check "reason: TODO denied" deny "$model" "$(mp sonnet 'Model reason: TODO')"
check "reason: n/a denied" deny "$model" "$(mp sonnet 'Model reason: n/a')"
check "reason: suggested model denied" deny "$model" "$(mp sonnet 'Model reason: suggested model')"
check "reason: the suggested model for this agent denied" deny "$model" "$(mp sonnet 'Model reason: the suggested model for this agent')"
check "reason: only repeats the model name denied" deny "$model" "$(mp sonnet 'Model reason: sonnet sonnet sonnet sonnet')"
check "reason: label mid-line does not count" deny "$model" "$(mp sonnet 'see the Model reason: needs a judgment call across three modules')"
check "reason: inside a fenced block does not count" deny "$model" "$(mp sonnet $'Example:\n```\nModel reason: needs a judgment call across three modules\n```\nGo.')"
check "reason: after a closed fenced block counts" allow "$model" "$(mp sonnet $'```\nx\n```\nModel reason: needs a judgment call across three modules')"
globdir="$(mktemp -d)"; touch "$globdir"/a.txt "$globdir"/b.txt "$globdir"/c.txt
check_in() { local d="$1" back="$PWD"; shift; cd "$d" || return 1; check "$@"; cd "$back" || return 1; }
check_in "$globdir" "reason: 3 words with * is not glob-expanded, denied" deny "$model" "$(mp sonnet 'Model reason: fix * now')"
check_in "$globdir" "reason: [ and ? kept literal, 3 words denied" deny "$model" "$(mp sonnet 'Model reason: [a-c].txt ?.txt')"
check_in "$globdir" "reason: 4 words with * allowed" allow "$model" "$(mp sonnet 'Model reason: rewrite * matching files carefully')"
rm -rf "$globdir"
check "fork exempt without model" allow "$model" "$(mp '' 'x' fork)"
check "fork exempt with sonnet and no reason" allow "$model" "$(mp sonnet 'x' fork)"
check "missing model still denied" deny "$model" "$agent_nomodel"
check "bad JSON allowed" allow "$model" 'not json {'
check "non-string prompt with sonnet denied" deny "$model" '{"tool_name":"Agent","tool_input":{"subagent_type":"executor","model":"sonnet","prompt":5}}'
mdeny() { printf '%s' "$1" | $model; }
check_out() { if eval "$2"; then pass=$((pass + 1)); echo "ok   - $1"; else fail=$((fail + 1)); echo "FAIL - $1"; fi; }
out_reason="$(mdeny "$(mp sonnet 'x')")"
check_out "denial shows the exact line and an example" 'grep -q "Model reason:" <<<"$out_reason" && grep -q "haiku would likely miss it" <<<"$out_reason"'
check_out "denial points lookups and mechanical edits at haiku" 'grep -qi "lookups" <<<"$out_reason" && grep -qi "mechanical edits" <<<"$out_reason"'
check_out "sonnet denial does not carry the opus note" '! grep -qi "sonnet already failed" <<<"$out_reason"'
out_opus="$(mdeny "$(mp opus 'x')")"
check_out "opus denial adds the architecture or failed-sonnet note" 'grep -qi "architecture" <<<"$out_opus" && grep -qi "sonnet already failed" <<<"$out_opus"'
out_nomodel="$(mdeny "$agent_nomodel")"
check_out "missing-model denial also mentions the reason line" 'grep -q "Model reason:" <<<"$out_nomodel"'
# --- Escape hatch: off-file TTL and env ---
touch "$off"
check "fresh off-file disables gate" allow "$gate" "$edit"
check "fresh off-file disables Bash gate" allow "$gate" "$(bash_payload 'echo hi > somefile')"
check "fresh off-file disables require-agent-model" allow "$model" "$agent_nomodel"
out="$(echo '{}' | $remind)"; if [ -z "$out" ]; then pass=$((pass + 1)); echo "ok   - fresh off-file silences reminder"; else fail=$((fail + 1)); echo "FAIL - reminder not silenced: $out"; fi
touch -d '13 hours ago' "$off"
check "13h-old off-file does not disable gate" deny "$gate" "$edit"
check "13h-old off-file does not disable require-agent-model" deny "$model" "$agent_nomodel"
out="$(echo '{}' | $remind)"; if grep -q 'Delegation mode' <<<"$out"; then pass=$((pass + 1)); echo "ok   - 13h-old off-file: reminder still emitted"; else fail=$((fail + 1)); echo "FAIL - reminder missing: $out"; fi
expiry_gate_out="$(printf '%s' "$edit" | $gate)"
expiry_remind_out="$(echo '{}' | $remind)"
expiry_model_out="$(printf '%s' "$agent_nomodel" | $model)"
if grep -q 'expired' <<<"$expiry_gate_out" && grep -q 'expired' <<<"$expiry_remind_out" && grep -q 'expired' <<<"$expiry_model_out"; then
  pass=$((pass + 1)); echo "ok   - expiry note shown in all three"; else fail=$((fail + 1)); echo "FAIL - expiry note missing"; fi
[ -e "$off" ] && { pass=$((pass + 1)); echo "ok   - stale off-file not deleted"; } || { fail=$((fail + 1)); echo "FAIL - stale off-file deleted"; }
rm -f "$off"
export CLAUDE_DELEGATE_GATE=off
check "env off disables gate" allow "$gate" "$edit"
check "env off disables require-agent-model" allow "$model" "$agent_nomodel"
out="$(echo '{}' | $remind)"; if [ -z "$out" ]; then pass=$((pass + 1)); echo "ok   - env off silences reminder"; else fail=$((fail + 1)); echo "FAIL - env off reminder: $out"; fi
unset CLAUDE_DELEGATE_GATE
export CLAUDE_DELEGATE_GATE_OFF_FILE="$HOME/custom.off"; touch "$CLAUDE_DELEGATE_GATE_OFF_FILE"
check "off-file path override honoured" allow "$gate" "$edit"
unset CLAUDE_DELEGATE_GATE_OFF_FILE
# shared file missing -> gate ON
iso="$(mktemp -d)"; cp "$hooks/delegate-gate.sh" "$iso/"; touch "$off"
check "missing shared file behaves as gate ON" deny "bash $iso/delegate-gate.sh" "$edit"
rm -f "$off"
# off-file must be a regular file, or a link to one, judged by the target
unset CLAUDE_DELEGATE_GATE
od="$(mktemp -d)"; export CLAUDE_DELEGATE_GATE_OFF_FILE="$od/the.off"
mkdir "$od/the.off"
check "fresh directory at the off-file path is not an off-file" deny "$gate" "$edit"
rm -rf "$od/the.off"; touch -d '13 hours ago' "$od/old"; touch "$od/new"
ln -s "$od/old" "$od/the.off"; touch -h "$od/the.off"
check "fresh link to a stale file is stale (gate ON)" deny "$gate" "$edit"
rm -f "$od/the.off"; ln -s "$od/new" "$od/the.off"; touch -h -d '13 hours ago' "$od/the.off"
check "stale link to a fresh file is fresh (gate off)" allow "$gate" "$edit"
rm -f "$od/the.off"; mkdir "$od/d"; ln -s "$od/d" "$od/the.off"
check "link to a directory is not an off-file" deny "$gate" "$edit"
rm -f "$od/the.off"; ln -s "$od/missing" "$od/the.off"
check "dangling link is not an off-file" deny "$gate" "$edit"
unset CLAUDE_DELEGATE_GATE_OFF_FILE; rm -rf "$od"

# --- no-agent-mention.py ---
pr() { jq -n --arg c "$1" '{tool_name:"Bash",tool_input:{command:$c}}'; }
check "commit clean allowed" allow "$mention" "$(pr 'git commit -m "fix parser"')"
check "commit with Co-Authored-By Claude denied" deny "$mention" "$(pr 'git commit -m "fix

Co-Authored-By: Claude <x@y.z>"')"
check "commit mentioning .claude path allowed" allow "$mention" "$(pr 'git commit -m "update .claude/settings"')"
check "gh pr create clean body allowed" allow "$mention" "$(pr 'gh pr create --title "Fix parser" --body "Fixes the parser"')"
check "gh pr create banned body denied" deny "$mention" "$(pr 'gh pr create --title "Fix" --body "Generated with Claude Code"')"
check "gh pr create banned title (-t) denied" deny "$mention" "$(pr 'gh pr create -t "Written by Claude" -b "ok"')"
check "gh pr edit banned --body= denied" deny "$mention" "$(pr 'gh pr edit 5 --body="Co-Authored-By: Claude <a@b.c>"')"
check "gh pr comment banned body denied" deny "$mention" "$(pr 'gh pr comment 5 -b "made with Claude Code"')"
printf 'summary\n\nGenerated with Claude Code\n' > "$HOME/body-bad.md"
printf 'summary only\n' > "$HOME/body-ok.md"
check "gh pr create banned --body-file denied" deny "$mention" "$(pr "gh pr create --title t --body-file $HOME/body-bad.md")"
check "gh pr create clean -F allowed" allow "$mention" "$(pr "gh pr create --title t -F $HOME/body-ok.md")"
check "gh pr create unreadable body-file allowed" allow "$mention" "$(pr 'gh pr create --title t --body-file /nonexistent/x.md')"
check "gh pr view with unrelated text allowed" allow "$mention" "$(pr 'gh pr view 5 --json title')"
check "gh pr create body with repo path ai-code-agents/claude/hooks allowed" allow "$mention" "$(pr 'gh pr create --title t --body "touches ai-code-agents/claude/hooks and ~/.claude/hooks"')"
check "gh pr create body with claude-code path denied (existing matcher)" deny "$mention" "$(pr 'gh pr create --title t --body "see plugins/claude-code/x"')"
check "commit then gh pr in one command: banned PR body denied" deny "$mention" "$(pr 'git commit -m ok && gh pr create --title t --body "Generated with Claude"')"

# --- delegate-gate: targets held in variables and writes inside command bodies ---
# A target that cannot be resolved stays ALLOWED (a temporary file through a variable is everyday).
for c in 'F=/abs/file && echo hi > "$F"' 'F=/abs/file; echo hi > "$F"' 'F=/abs/file; echo hi >> $F' 'OUT=/abs/out; echo hi | tee "$OUT"' \
  'F=/abs/file; sed -i s/a/b/ "$F"' 'F=/abs/file; cp x "$F"; echo y > "$F"' 'D=/abs/dir; echo hi > "$D/x.txt"' 'F=rel.txt; echo hi > "$F"' \
  "bash -c 'echo hi > /abs/file'" "sh -c 'echo hi | tee /abs/file'" 'bash -c "echo hi > /abs/file"' "eval 'echo hi > /abs/file'" \
  "bash -c 'F=/abs/file; echo hi > \"\$F\"'" 'F=/abs/file; eval "echo hi > \$F"' 'F=/abs/file; bash -c "echo hi > \$F"' \
  "bash -c \"bash -c 'echo hi > /abs/deep'\"" "bash -c \"bash -c \\\"sh -c 'echo hi > /abs/deeper'\\\"\"" 'env -S "sh -c \"echo hi > /abs/f\""'; do
  check "deny: $c" deny "$gate" "$(bash_payload "$c")"
done
for c in "F=$scratch/x && echo hi > \"\$F\"" "OUT=$scratch/o; echo hi | tee \"\$OUT\"" "F=$HOME/.claude/n.md; sed -i s/a/b/ \"\$F\"" \
  "D=$scratch; echo hi > \"\$D/x.txt\"" "bash -c 'echo hi > $scratch/f'" "bash -c 'F=$scratch/f; echo hi > \"\$F\"'" \
  "F=$scratch/f; eval \"echo hi > \$F\"" "eval 'echo hi > $HOME/.claude/x'" "F=/dev/null; echo hi > \$F" \
  'f=$(mktemp); echo hi > "$f"' 'f=$(mktemp); cmd | tee "$f"' 'echo hi > "$OUTFILE"' 'for f in a b; do echo hi > "$f"; done' \
  'echo hi > "$f" ; f=/abs/after' 'if true; then F=/abs/f; fi; echo hi > "$F"' 'F=/abs/f; unset F; echo hi > "$F"' \
  'cmd && F=/abs/f; echo hi > "$G"' "bash -c 'echo hi > \"\$OUT\"'" "bash -c 'f=\$(mktemp); echo hi > \"\$f\"'" \
  "bash -c 'echo \"a > b\"'" "echo 'bash -c \"echo hi > /abs/file\"'" 'echo "F=/abs/file; echo hi > $F"' "bash -c 'ls /abs'" \
  "bash -c 'echo hi > /abs/file" 'F=/abs/f; echo hi > ${F}'; do
  check "allow: $c" allow "$gate" "$(bash_payload "$c")"
done
for c in 'F=/abs/file && echo hi > "$F"' "bash -c 'echo hi > /abs/file'" 'F=/abs/f; sed -i s/a/b/ "$F"' 'F=/abs/f; eval "echo > \$F"'; do
  check "subagent allowed: $c" allow "$gate" "$(sub_bash_payload "$c")"
done
touch "$off"
check "fresh off-file disables variable-target check" allow "$gate" "$(bash_payload 'F=/abs/file; echo hi > "$F"')"
rm -f "$off"
# without the shared walker only literal targets in the line are judged, as before
iso="$(mktemp -d)"; cp "$hooks/delegate-gate.sh" "$hooks/_gate-common.sh" "$hooks/_bash-write-check.py" "$iso/"
check "no walker: variable target allowed as before" allow "bash $iso/delegate-gate.sh" "$(bash_payload 'F=/abs/file; echo hi > "$F"')"
check "no walker: body write allowed as before" allow "bash $iso/delegate-gate.sh" "$(bash_payload "bash -c 'echo hi > /abs/file'")"
check "no walker: literal target still denied" deny "bash $iso/delegate-gate.sh" "$(bash_payload 'echo hi > /abs/file')"
rm -rf "$iso"

# --- no-agent-mention.py: message files from the directory the command runs in, variables, bodies ---
prc() { jq -n --arg c "$1" --arg d "$2" '{tool_name:"Bash",cwd:$d,tool_input:{command:$c}}'; }
proj="$HOME/proj"; mkdir -p "$proj/sub" "$proj/other"
printf 'fix\n\nGenerated with Claude Code\n' > "$proj/sub/bad.txt"; printf 'fix the parser\n' > "$proj/sub/ok.txt"
printf 'fine\n' > "$proj/bad.txt"   # same name, clean, in the cwd itself: the cd must win
printf 'summary\n\nGenerated with Claude Code\n' > "$proj/sub/pbad.md"; printf 'summary only\n' > "$proj/sub/pok.md"
printf 'fine\n' > "$proj/pbad.md"
for pair in "commit|git commit -F" "pr|gh pr create --title t --body-file"; do
  k="${pair%%|*}"; v="${pair#*|}"
  bad="bad.txt"; ok="ok.txt"; [ "$k" = pr ] && { bad="pbad.md"; ok="pok.md"; }
  check "$k: literal cd, relative file with attribution denied" deny "$mention" "$(prc "cd sub && $v $bad" "$proj")"
  check "$k: literal cd, relative clean file allowed" allow "$mention" "$(prc "cd sub && $v $ok" "$proj")"
  check "$k: cd with a variable path, attribution denied" deny "$mention" "$(prc "D=sub; cd \"\$D\" && $v $bad" "$proj")"
  check "$k: cd with a variable path, clean allowed" allow "$mention" "$(prc "D=sub; cd \"\$D\" && $v $ok" "$proj")"
  check "$k: absolute cd, attribution denied" deny "$mention" "$(prc "cd $proj/sub && $v $bad" "/")"
  check "$k: inside bash -c, attribution denied" deny "$mention" "$(prc "bash -c 'cd sub && $v $bad'" "$proj")"
  check "$k: inside bash -c, clean allowed" allow "$mention" "$(prc "bash -c 'cd sub && $v $ok'" "$proj")"
  check "$k: inside eval, attribution denied" deny "$mention" "$(prc "eval 'cd sub && $v $bad'" "$proj")"
  check "$k: cd to a directory without the file unreadable" "$([ $k = commit ] && echo deny || echo allow)" "$mention" "$(prc "cd other && $v $bad" "$proj")"
done
check "commit: git -C, attribution denied" deny "$mention" "$(prc "git -C sub commit -F bad.txt" "$proj")"
check "commit: git -C, clean allowed" allow "$mention" "$(prc "git -C sub commit -F ok.txt" "$proj")"
check "commit: git -C inside a body, attribution denied" deny "$mention" "$(prc "sh -c 'git -C sub commit -F bad.txt'" "$proj")"
check "commit: env -C, attribution denied" deny "$mention" "$(prc "env -C sub git commit -F bad.txt" "$proj")"
check "commit: no cd, file in the cwd read (cwd given by the payload)" allow "$mention" "$(prc "git commit -F bad.txt" "$proj")"
check "commit: file named by --file= after cd, denied" deny "$mention" "$(prc "cd sub && git commit --file=bad.txt" "$proj")"
check "pr: gh body file with -F attached after cd denied" deny "$mention" "$(prc "cd sub && gh pr create --title t -Fpbad.md" "$proj")"
check "commit: unreadable file denied" deny "$mention" "$(prc "git commit -F /nonexistent/msg.txt" "$proj")"
check "commit: unreadable relative file after cd denied" deny "$mention" "$(prc "cd sub && git commit -F missing.txt" "$proj")"
check "pr: unreadable body file allowed (as before)" allow "$mention" "$(prc "cd sub && gh pr create --title t --body-file missing.md" "$proj")"
check "pr: body file - allowed" allow "$mention" "$(prc "cd sub && gh pr create --title t --body-file -" "$proj")"
check "message in a variable, attribution denied" deny "$mention" "$(pr 'M="Generated with Claude Code"; git commit -m "$M"')"
check "message in a variable with &&, attribution denied" deny "$mention" "$(pr 'M="Co-Authored-By: Claude <a@b.c>" && git commit -m "$M"')"
check "message in a variable, clean allowed" allow "$mention" "$(pr 'M="fix the parser"; git commit -m "$M"')"
check "message in a variable braces, attribution denied" deny "$mention" "$(pr 'M="made with Claude Code"; git commit -m "${M}"')"
check "pr title in a variable, attribution denied" deny "$mention" "$(pr 'T="Written by Claude"; gh pr create --title "$T" --body ok')"
check "pr body in a variable, attribution denied" deny "$mention" "$(pr 'B="Generated with Claude Code"; gh pr create --title t --body "$B"')"
check "pr body in a variable, clean allowed" allow "$mention" "$(pr 'B="all good"; gh pr create --title t --body "$B"')"
check "message in an outer variable used in a double-quoted body denied" deny "$mention" "$(pr "M='Generated with Claude Code'; bash -c \"git commit -m '\$M'\"")"
check "inline message in bash -c denied" deny "$mention" "$(pr "bash -c 'git commit -m \"Co-Authored-By: Claude <a@b.c>\"'")"
check "inline message in bash -c clean allowed" allow "$mention" "$(pr "bash -c 'git commit -m \"fix parser\"'")"
check "inline message in eval denied" deny "$mention" "$(pr "eval 'git commit -m \"Generated with Claude Code\"'")"
check "inline message in nested bodies denied" deny "$mention" "$(pr "bash -c \"sh -c 'git commit -m \\\"Generated with Claude Code\\\"'\"")"
check "pr text inside bash -c denied" deny "$mention" "$(pr "sh -c 'gh pr create --title t --body \"Generated with Claude Code\"'")"
check "variable inside a body set in the body, denied" deny "$mention" "$(pr "bash -c 'M=\"Generated with Claude Code\"; git commit -m \"\$M\"'")"
check "unresolvable message (command substitution) allowed as before" allow "$mention" "$(pr 'git commit -m "$(cat msg.txt)"')"
check "unresolvable message (environment variable) allowed as before" allow "$mention" "$(pr 'git commit -m "$MSG"')"
check "variable not certain (set in a branch) allowed as before" allow "$mention" "$(pr 'if x; then M="Generated with Claude Code"; fi; git commit -m "$M"')"
check "loop variable message allowed as before" allow "$mention" "$(pr 'for M in "Generated with Claude Code"; do git commit -m "$M"; done')"
check "text as data (echo) silent" allow "$mention" "$(pr 'echo "M=Generated with Claude Code; git commit -m \$M"')"
check "message var unrelated to the commit allowed" allow "$mention" "$(pr 'M="Generated with Claude Code"; echo $M; git commit -m fix')"
check "malformed payload allowed" allow "$mention" 'not json'
# isolated copies: without the shared walker the hook behaves as it did
iso="$(mktemp -d)"; mkdir "$iso/hooks"; cp "$(dirname "$pyhook")/no-agent-mention.py" "$iso/hooks/"
check "no walker: variable message allowed as before" allow "python3 $iso/hooks/no-agent-mention.py" "$(pr 'M="Generated with Claude Code"; git commit -m "$M"')"
check "no walker: body message allowed as before" allow "python3 $iso/hooks/no-agent-mention.py" "$(pr "bash -c 'git commit -m \"Generated with Claude Code\"'")"
check "no walker: literal message still denied" deny "python3 $iso/hooks/no-agent-mention.py" "$(pr 'git commit -m "Generated with Claude Code"')"
check "no walker: relative file read from the working directory as before" allow "python3 $iso/hooks/no-agent-mention.py" "$(prc "cd sub && gh pr create --title t --body-file pbad.md" "$proj")"
mkdir "$iso/local-hooks"; echo 'raise RuntimeError("broken")' > "$iso/local-hooks/_cmd_dirs.py"
check "broken walker: variable message allowed as before" allow "python3 $iso/hooks/no-agent-mention.py" "$(pr 'M="Generated with Claude Code"; git commit -m "$M"')"
# the repository layout, a copy of both directories side by side, and an installed layout of links
lh="$(cd "$hooks" && pwd)"; hk="$(dirname "$pyhook")"
iso2="$(mktemp -d)"; mkdir "$iso2/hooks" "$iso2/local-hooks"; cp "$hk"/no-agent-mention.py "$iso2/hooks/"; cp "$lh"/*.py "$iso2/local-hooks/"
check "copied side by side: variable message denied" deny "python3 $iso2/hooks/no-agent-mention.py" "$(pr 'M="Generated with Claude Code"; git commit -m "$M"')"
iso3="$(mktemp -d)"; ln -s "$hk" "$iso3/hooks"; ln -s "$lh" "$iso3/local-hooks"
check "linked layout: variable message denied" deny "python3 $iso3/hooks/no-agent-mention.py" "$(pr 'M="Generated with Claude Code"; git commit -m "$M"')"
iso4="$(mktemp -d)"; mkdir "$iso4/cfg"; ln -s "$lh" "$iso4/cfg/local-hooks"; mkdir "$iso4/cfg/hooks"; ln -s "$hk/no-agent-mention.py" "$iso4/cfg/hooks/no-agent-mention.py"
check "linked file beside linked local-hooks: variable message denied" deny "python3 $iso4/cfg/hooks/no-agent-mention.py" "$(pr 'M="Generated with Claude Code"; git commit -m "$M"')"
rm -rf "$iso" "$iso2" "$iso3" "$iso4"

# --- reassignment to a command's output drops the old value (stays allowed: unknown target) ---
for c in 'F=/abs/x; F=`mktemp`; echo hi > "$F"' 'F=/abs/x; F=$(mktemp); echo hi > "$F"' "F=$scratch/x; F=\`pwd\`/y; echo hi > \"\$F\"" \
  'F=/abs/x; F=$((1+2)); echo hi > "$F"' 'F=/abs/x; F=$G; echo hi > "$F"' 'F=/abs/x; F=/abs/*; echo hi > "$F"'; do
  check "allow: $c" allow "$gate" "$(bash_payload "$c")"
done
check "deny: assignment after the write does not hide it" deny "$gate" "$(bash_payload 'F=/abs/x; echo hi > "$F"; F=`mktemp`')"
for c in 'D=$(pwd)/x tee "$D" </dev/null' 'D=`pwd`/x tee "$D" </dev/null' 'env D=$(pwd)/x tee "$D" </dev/null' "bash -c 'D=\$(pwd)/x tee \"\$D\" </dev/null'" \
  'GIT_DIR=$(pwd)/.git git status > "$OUT"'; do
  check "allow: substitution in a prefix assignment, target unresolvable: $c" allow "$gate" "$(bash_payload "$c")"
done
# an unresolvable target is never a denial here, glued substitutions included
for c in 'echo x > $(pwd)/f' 'echo x > "$(pwd)"/f' 'echo x > pre$(pwd)post' 'echo x > `pwd`/f' 'tee $(pwd)/f </dev/null' \
  'git -C $(pwd)/a push origin main > "$OUT"' 'git -C `pwd`/a commit -m x > "$OUT"' 'git --git-dir=$(pwd)/.git status > "$OUT"' \
  "bash -c 'git -C \$(pwd)/a push origin main > \"\$OUT\"'" 'eval git -C $(pwd)/a push origin main'; do
  check "allow: unresolvable target with a glued substitution: $c" allow "$gate" "$(bash_payload "$c")"
done

# --- commit message file with the option attached (-Fmsg.txt) ---
for c in 'git commit -Fbad.txt' 'git commit -aFbad.txt' 'git commit -sF bad.txt' 'git commit -a -F bad.txt' 'git commit --file=bad.txt'; do
  check "attached -F file with attribution denied: $c" deny "$mention" "$(prc "cd sub && $c" "$proj")"
done
for c in 'git commit -Fok.txt' 'git commit -aFok.txt' 'git commit -am "fix parser"' 'git commit -mFbad.txt' 'git commit -am"fix parser"'; do
  check "clean or message form allowed: $c" allow "$mention" "$(prc "cd sub && $c" "$proj")"
done
check "attached -F unreadable file denied" deny "$mention" "$(prc "cd sub && git commit -Fmissing.txt" "$proj")"

# --- message sources: here-document on standard input, another program's -F, glued names, same-line file ---
hd() { printf "%s <<'EOF'\n%s\nEOF" "$1" "$2"; }
stubbin="$HOME/stubbin"; mkdir -p "$stubbin"; printf '#!/bin/sh\nexit 0\n' > "$stubbin/gh"; chmod +x "$stubbin/gh"
mention_gh="env PATH=$stubbin:$PATH python3 $pyhook"  # a gh on PATH, whatever the machine has
check "-F - here-document, clean body allowed" allow "$mention" "$(pr "$(hd 'git commit -F -' 'fix parser')")"
check "-F - here-document, crediting body denied" deny "$mention" "$(pr "$(hd 'git commit -F -' 'Generated with Claude Code')")"
check "--file=- here-document after git add, clean allowed" allow "$mention" "$(pr "$(hd 'git add -A && git commit --file=-' 'fix parser')")"
check "/dev/stdin here-document, crediting body denied" deny "$mention" "$(pr "$(hd 'git commit -F /dev/stdin' 'Co-Authored-By: Claude <x@y.z>')")"
check "-F - here-document plus another input denied" deny "$mention" "$(pr "$(hd 'git commit -F - < /etc/hostname' 'fix parser')")"
check "-F - here-document on fd 3 denied" deny "$mention" "$(pr $'git commit -F - 3<<\'EOF\'\nfix parser\nEOF')"
check "-F - piped and here-document denied" deny "$mention" "$(pr "$(hd 'echo x | git commit -F -' 'fix parser')")"
check "-F - unquoted here-document with a substitution denied" deny "$mention" "$(pr $'git commit -F - <<EOF\n$(cat x)\nEOF')"
check "-F - here-document with an editor run denied" deny "$mention" "$(pr "$(hd 'git -c core.editor=true commit -e -F -' 'fix parser')")"
check "-F - with no here-document denied" deny "$mention" "$(pr 'git commit -F -')"
check "gh api -F body=@missing beside a commit denied (as before)" deny "$mention_gh" "$(pr 'git commit -m "fix parser" && gh api -X PATCH repos/o/r/pulls/1 -F body=@/nonexistent/b.md')"
check "awk -F beside a commit denied (as before)" deny "$mention" "$(pr "awk -F'|' '{print \$1}' x; git commit -m 'fix parser'")"
check "-F in a here-document body denied (as before)" deny "$mention_gh" "$(pr "$(hd 'cat > notes.md' 'gh api x -F body=@b.md')
git commit -m 'fix parser'")"
check "-F after a prose word (not a program on PATH) denied" deny "$mention_gh" "$(pr "$(hd 'cat > notes.md' 'call gh api -F body=@b.md')
git commit -m 'fix parser'")"
check "-F after a git word is still the commit's: denied" deny "$mention" "$(pr 'echo commit | xargs -I{} git {} -F /nonexistent/m.txt')"
check "-F of a function defined on the line denied" deny "$mention" "$(pr 'f() { git commit "$@"; }; f -F /nonexistent/m.txt')"
check "-F after an unknown variable denied" deny "$mention" "$(pr 'git commit -m ok && ssh h $X -F /nonexistent/m.txt')"
check "glued name in a brace group, clean file allowed" allow "$mention" "$(pr "{ git commit -F $HOME/body-ok.md; }")"
check "glued name in a substitution, crediting file denied (no longer resolved)" deny "$mention" "$(pr "echo \$(git commit -F $HOME/body-bad.md)")"
check "escaped glued name is another file: denied" deny "$mention" "$(pr "git commit -F $HOME/body-ok.md\\;")"
check "file written by cat here-document then committed, clean allowed" allow "$mention" "$(pr "$(hd 'cat > m.txt' 'fix parser')
git commit -F m.txt")"
check "file written by cat here-document then committed, crediting denied" deny "$mention" "$(pr "$(hd 'cat > m.txt' 'Generated with Claude Code')
git commit -F m.txt")"
check "file written then changed on the line denied" deny "$mention" "$(pr "$(hd 'cat > m.txt' 'fix parser')
git checkout -- m.txt; git commit -F m.txt")"
check "crediting --trailer denied" deny "$mention" "$(pr 'git commit -m "fix parser" --trailer "Co-authored-by: Claude <x@y.z>"')"
check "crediting here-document body on a commit line denied" deny "$mention" "$(pr "$(hd 'cat > notes.md' 'Generated with Claude Code')
git commit -m docs")"
# another program's --file: not a commit message file when its owner is plainly not git or gh:
# a name that resolves to an executable on the hook's PATH (harmless stubs; none may ever run)
for n in sometool tool log; do printf '#!/bin/sh\n: > "%s"\n' "$HOME/stub-ran" > "$stubbin/$n"; chmod +x "$stubbin/$n"; done
printf 'data\n' > "$stubbin/plainfile"; ln -s "$(command -v git)" "$stubbin/zz"
mention_tool="env PATH=$stubbin:$PATH python3 $pyhook"
for c in 'sometool start --file missing.json; git add a.md; git commit -q -m "Update docs"' \
  'git status --short; sometool start --file missing.json; echo "committed state"' \
  'git commit -m ok && sometool --file=missing.json 2>/dev/null' $'git commit -m ok\nsometool start --file missing.json | tail -3' \
  "$stubbin/sometool start --file missing.json; git commit -m ok" 'echo hi > m.txt; sometool --file m.txt; git commit -m ok'; do
  check "another program's --file allowed: $c" allow "$mention_tool" "$(pr "$c")"
done
for c in 'git commit --file /nonexistent/m.txt' \
  'sometool start --file missing.json; git commit -F /nonexistent/m.txt' \
  "sometool start --file missing.json; git commit -F $HOME/body-bad.md" \
  "sometool --file $HOME/body-bad.md; git commit -m ok" \
  'sometool --file missing.json; git commit --file missing.json' \
  'git commit -m ok; sometool -F missing.json' \
  'echo commit | xargs -I{} git {} --file /nonexistent/m.txt' \
  'echo commit | xargs tool --file /nonexistent/m.txt; git status' \
  'git add a; sudo sometool --file /nonexistent/m.txt; git commit -m ok' \
  'sh -s -- --file /nonexistent/m.txt; git commit -m ok' \
  'f() { git commit "$@"; }; f --file /nonexistent/m.txt' \
  'alias nosuchalias-g=git; nosuchalias-g ci --file /nonexistent/m.txt; echo commit' \
  'echo git; G=gi; ${G}t commit -m ok; ${G}t ci --file /nonexistent/m.txt' \
  'git commit -m ok; tool $SUB --file /nonexistent/m.txt' \
  'git commit >>| log --file /nonexistent/m.txt' \
  'git commit -m ok &| log --file /nonexistent/m.txt' \
  'git commit -m x *(N) log --file /nonexistent/m.txt' \
  'git commit -m x $[ 1 | 2 ] --file /nonexistent/m.txt' \
  'gh api x --file /nonexistent/m.txt; git commit -m ok' \
  'echo hi > m.txt; nosuchalias-g ci --file m.txt; git log --grep commit' \
  'echo hi > ./m.txt; nosuchalias-g ci --file m.txt; git log --grep commit' \
  'echo --file /nonexistent/m.txt | xargs git commit' \
  'echo --file /nonexistent/m.txt | parallel git commit' \
  'echo --file /nonexistent/m.txt > a; xargs -a a git commit' \
  'echo --file /nonexistent/m.txt > a; /usr/bin/x""args -a a git commit' \
  'echo --file /nonexistent/m.txt | sh; echo git commit' \
  '{ echo --file /nonexistent/m.txt; } | python3 run.py git commit' \
  $'echo --file /nonexistent/m.txt |\npython3 run.py; echo git commit' \
  'echo --file /nonexistent/m.txt | while read -r a b; do git commit "$a" "$b"; done' \
  'set -- --file /nonexistent/m.txt; git commit "$@"' \
  'for x in --file /nonexistent/m.txt; do git commit $x; done' \
  'echo --file=/nonexistent/m.txt; git commit $_' \
  'echo --file /nonexistent/m.txt > >(sh run); echo git commit' \
  'echo hi > m.txt; nosuchalias-g ci --file ./m.txt; git log --grep commit' \
  'echo hi > m.txt; nosuchalias-g ci --file sub/m.txt; git log --grep commit' \
  'echo hi > m.txt; nosuchalias-g ci --file .//m.txt; git log --grep commit' \
  'nosuchtool-xyz start --file missing.json; git add a.md; git commit -q -m "Update docs"' \
  'git status --short; nosuchtool-xyz start --file missing.json; echo "committed state"' \
  './sometool start --file missing.json; git commit -m ok' \
  'bin/sometool start --file missing.json; git commit -m ok' \
  "$stubbin/plainfile --file missing.json; git commit -m ok" \
  'zz ci --file /nonexistent/m.txt; echo git commit' \
  'pushd /tmp; sometool --file missing.json; git commit -m ok' \
  'PATH=/tmp/x; sometool --file missing.json; git commit -m ok' \
  'path=/tmp/x; sometool --file missing.json; git commit -m ok' \
  'commands[sometool]=/tmp/x; sometool --file missing.json; git commit -m ok' \
  'autoload sometool; sometool --file missing.json; git commit -m ok' \
  'function sometool { :; }; sometool --file missing.json; git commit -m ok'; do
  check "--file still denied: $c" deny "$mention_tool" "$(pr "$c")"
done
check "a relative PATH entry before the tool keeps it in doubt" deny "env PATH=.:$stubbin:$PATH python3 $pyhook" "$(pr 'sometool --file missing.json; git commit -m ok')"
# one plain `cd /abs/path` first on the line cannot change what a bare name runs
for c in 'cd /tmp && sometool --file missing.json; git commit -m ok' \
  'cd /tmp/config-x && sometool --file=missing.json; git commit -m ok' $'cd /tmp\nsometool --file missing.json\ngit commit -m ok' \
  "cd $proj/sub && sometool --file missing.json; git commit --file ok.txt"; do
  check "after a plain cd, another program's --file allowed: $c" allow "$mention_tool" "$(prc "$c" "$proj")"
done
for c in 'cd /tmp && sometool --file missing.json; git commit -F /nonexistent/m.txt' \
  "cd $proj/sub && sometool --file missing.json; git commit --file missing.txt" \
  "cd $proj/sub && sometool --file missing.json; git commit --file bad.txt" \
  "cd $proj/sub && sometool --file m.json; git commit --file m.json" \
  'cd /tmp && nosuchalias-g ci --file missing.json; git log --grep commit' \
  'cd /tmp && ./sometool --file missing.json; git commit -m ok' \
  "cd /tmp && $stubbin/sometool --file missing.json; git commit -m ok" \
  'cd sub && sometool --file missing.json; git commit -m ok' \
  'cd ~ && sometool --file missing.json; git commit -m ok' \
  'cd "$D" && sometool --file missing.json; git commit -m ok' \
  'cd $(pwd) && sometool --file missing.json; git commit -m ok' \
  'cd -P /tmp && sometool --file missing.json; git commit -m ok' \
  'cd -- /tmp && sometool --file missing.json; git commit -m ok' \
  'cd /tmp /var && sometool --file missing.json; git commit -m ok' \
  'cd && sometool --file missing.json; git commit -m ok' \
  'cd /tmp || sometool --file missing.json; git commit -m ok' \
  'cd /tmp | cat; sometool --file missing.json; git commit -m ok' \
  'true && cd /tmp && sometool --file missing.json; git commit -m ok' \
  'cd /tmp && cd /var && sometool --file missing.json; git commit -m ok' \
  'cd /tmp && sometool --file missing.json; cd /var; git commit -m ok' \
  'builtin cd /tmp && sometool --file missing.json; git commit -m ok' \
  'cd /tmp && popd; sometool --file missing.json; git commit -m ok' \
  'CDPATH=/x; cd /tmp && sometool --file missing.json; git commit -m ok' \
  'cd /tmp && CDPATH=/x sometool --file missing.json; git commit -m ok' \
  'cd() { :; }; cd /tmp && sometool --file missing.json; git commit -m ok' \
  'function cd { :; }; cd /tmp && sometool --file missing.json; git commit -m ok' \
  'alias cd=pushd; cd /tmp && sometool --file missing.json; git commit -m ok' \
  'chpwd_functions+=x; cd /tmp && sometool --file missing.json; git commit -m ok' \
  'cd /tmp && PATH=/tmp/x; sometool --file missing.json; git commit -m ok'; do
  check "--file still denied: $c" deny "$mention_tool" "$(prc "$c" "$proj")"
done
for p in "$stubbin:$PATH:." "$stubbin:$PATH:" "$stubbin::$PATH" "$stubbin:rel:$PATH"; do
  check "after a cd, an empty or relative PATH entry keeps it in doubt: ${p#"$stubbin":}" deny "env PATH=$p python3 $pyhook" "$(pr 'cd /tmp && sometool --file missing.json; git commit -m ok')"
done
check "a real commit after a cd reads the file there, as before" deny "$mention_tool" "$(prc "cd $proj/sub && git commit --file bad.txt" "$proj")"
check_out "resolving a name never runs the program" '[ ! -e "$HOME/stub-ran" ]'
# lines that may redefine what a command runs: no new rule applies
for pre in "eval 'f() { :; }'; " 'alias g=git; ' 'f() { :; }; ' 'hash -p /bin/true awk; ' '. ./defs.sh; ' 'source defs.sh; ' \
  'export PATH=/tmp/x:/usr/bin; ' 'PATH=/tmp/x:/usr/bin; ' 'command -v git; ' 'builtin true; ' 'exec 3>&-; ' 'enable -n echo; ' \
  'BASH_ENV=x; ' 'git config core.hooksPath h; ' 'GIT_EDITOR=x; '; do
  check "redefining line keeps the old reading: $pre" deny "$mention" "$(pr "${pre}$(hd 'git commit -F -' 'fix parser')")"
done
check "a function named git keeps the old reading" deny "$mention" "$(pr "git() { command git \"\$@\"; }
$(hd 'git commit -F -' 'fix parser')")"
check "a git binary that is not the git on PATH keeps the old reading" deny "$mention" "$(pr "$(hd '/tmp/nonexistent/git commit -F -' 'fix parser')")"
check "an earlier command that may write the hooks keeps the old reading" deny "$mention" "$(pr "cp x .git/ho''oks/commit-msg; $(hd 'git commit -F -' 'fix parser')")"
check "cd and git add before the commit still allowed" allow "$mention" "$(pr $'cd /tmp && git add -A && git commit -q -F - <<\'EOF\' 2>&1 | tail -3\nfix parser\nEOF')"
# plain directory words (a path holding a redefine-list word) after -C, cd or pushd
check "path word: git -C /tmp/config-x commit allowed" allow "$mention" "$(pr "$(hd 'git -C /tmp/config-x commit -F -' 'fix typo')")"
check "path word: cd /tmp/config-x then commit allowed" allow "$mention" "$(pr "$(hd 'cd /tmp/config-x && git commit -F -' 'fix typo')")"
check "pre-existing, not part of this fix: pushd /tmp/hooks-x then commit denied" deny "$mention" "$(pr "$(hd 'pushd /tmp/hooks-x && git commit -F -' 'fix typo')")"
check "pre-existing, not part of this fix: pushd /tmp/x then commit denied (the path word is not the reason)" deny "$mention" "$(pr "$(hd 'pushd /tmp/x && git commit -F -' 'fix typo')")"
check "path word: two -C, second holds a word, allowed" allow "$mention" "$(pr "$(hd 'git -C /a -C /tmp/config-x commit -F -' 'fix typo')")"
check "path word: cd and -C both hold a word, allowed" allow "$mention" "$(pr "$(hd 'cd /tmp/config-x && git -C /tmp/hooks-y commit -F -' 'fix typo')")"
check "path word: -C dir, crediting body denied" deny "$mention" "$(pr "$(hd 'git -C /tmp/config-x commit -F -' 'fix typo

Co-Authored-By: Claude <x@y.z>')")"
check "path word: cd dir, crediting body denied" deny "$mention" "$(pr "$(hd 'cd /tmp/config-x && git commit -F -' 'fix typo

Generated with Claude Code')")"
check "path word: -C with a space in the dir still denied" deny "$mention" "$(pr "$(hd 'git -C "/tmp/a export" commit -F -' 'fix typo')")"
check "path word: -C dir holding ; and export still denied" deny "$mention" "$(pr "$(hd "git -C '/tmp/a;export PATH=x' commit -F -" 'fix typo')")"
check "pre-existing, not part of this fix: -C -c clean body allowed" allow "$mention" "$(pr "$(hd 'git -C -c commit -F -' 'fix typo')")"
check "pre-existing, not part of this fix: -C -c crediting body denied" deny "$mention" "$(pr "$(hd 'git -C -c commit -F -' 'fix typo

Co-Authored-By: Claude <x@y.z>')")"
check "path word: -C x then -c alias still denied" deny "$mention" "$(pr "$(hd 'git -C x -c alias.commit=y commit -F -' 'fix typo')")"
check "path word: git config before the commit still denied" deny "$mention" "$(pr "$(hd 'git -C x config user.name a; git commit -F -' 'fix typo')")"
check "path word: cd with a substitution still denied" deny "$mention" "$(pr "$(hd 'cd "$(git config core.hooksPath)" && git commit -F -' 'fix typo')")"
check "path word: cd x then export still denied" deny "$mention" "$(pr "$(hd 'cd x; export PATH=/y; git commit -F -' 'fix typo')")"
check "path word: cd with a second word still denied" deny "$mention" "$(pr "$(hd 'cd x export && git commit -F -' 'fix typo')")"
check "path word: cd -P dir still denied" deny "$mention" "$(pr "$(hd 'cd -P /tmp/config-x && git commit -F -' 'fix typo')")"
check "path word: --git-dir= value still denied" deny "$mention" "$(pr "$(hd 'git --git-dir=/tmp/config-x/.git commit -F -' 'fix typo')")"
check "path word: pathspec after -- still denied" deny "$mention" "$(pr "$(hd 'git commit -F - -- docs/hooks.md' 'fix typo')")"
check "path word: attached -Cx still denied" deny "$mention" "$(pr "$(hd 'git -Cx commit -F -' 'fix typo')")"
check "path word: env -C dir before git still denied" deny "$mention" "$(pr "$(hd 'env -C /tmp/config-x git commit -F -' 'fix typo')")"
check "path word: -C after the commit word still denied" deny "$mention" "$(pr "$(hd 'git -C /tmp/x commit -F - -C HEAD' 'fix typo')")"
check "path word: git add -- -C config then commit still denied" deny "$mention" "$(pr "$(hd 'git add -- -C config; git commit -F -' 'fix typo')")"
check "path word: git add -C config then commit still denied" deny "$mention" "$(pr "$(hd 'git add -C config; git commit -F -' 'fix typo')")"
check "path word: -C dir on add and on commit, allowed (fixed with this change)" allow "$mention" "$(pr "$(hd 'git -C /tmp/config-x add f.txt && git -C /tmp/config-x commit -F -' 'fix typo')")"
check "path word: -C dir on add and on commit, crediting body denied" deny "$mention" "$(pr "$(hd 'git -C /tmp/config-x add f.txt && git -C /tmp/config-x commit -F -' 'fix typo

Co-Authored-By: Claude <x@y.z>')")"
check "path word: if cd /tmp/config-x then commit, allowed (as with /tmp/x)" allow "$mention" "$(pr "$(hd 'if cd /tmp/config-x; then git commit -F -' 'fix typo')"$'\nfi')"
check "path word: if cd /tmp/config-x then commit, crediting body denied" deny "$mention" "$(pr "$(hd 'if cd /tmp/config-x; then git commit -F -' 'fix typo

Co-Authored-By: Claude <x@y.z>')"$'\nfi')"
check "path word: cd . then commit allowed (a bare dot is a plain word)" allow "$mention" "$(pr "$(hd 'cd . && git commit -F -' 'fix typo')")"
check "path word: cd . then commit, crediting body denied" deny "$mention" "$(pr "$(hd 'cd . && git commit -F -' 'fix typo

Co-Authored-By: Claude <x@y.z>')")"
check "path word: git -C . commit allowed (a bare dot is a plain word)" allow "$mention" "$(pr "$(hd 'git -C . commit -F -' 'fix typo')")"
check "path word: git -C . commit, crediting body denied" deny "$mention" "$(pr "$(hd 'git -C . commit -F -' 'fix typo

Co-Authored-By: Claude <x@y.z>')")"
check "pre-existing, not part of this fix: git -C commit commit clean body allowed" allow "$mention" "$(pr "$(hd 'git -C commit commit -F -' 'fix typo')")"
check "pre-existing, not part of this fix: git -C commit commit crediting body denied" deny "$mention" "$(pr "$(hd 'git -C commit commit -F -' 'fix typo

Co-Authored-By: Claude <x@y.z>')")"
# bounds: a long line of repeated message files and a named pipe must be denied quickly
timed() {  # timed NAME LIMIT-SECONDS PAYLOAD-FILE
  local name="$1" limit="$2" file="$3" t0 t1 out
  t0=$(date +%s%N); out="$(timeout 60 python3 "$pyhook" < "$file")"; t1=$(date +%s%N)
  local ms=$(( (t1 - t0) / 1000000 ))
  if grep -q '"permissionDecision": *"deny"' <<<"$out" && [ "$ms" -lt $((limit * 1000)) ]; then
    pass=$((pass + 1)); echo "ok   - $name (${ms} ms)"
  else fail=$((fail + 1)); echo "FAIL - $name (${ms} ms, limit ${limit}s, output: ${out:0:80})"; fi
}
big="$HOME/big.json"
python3 - "$big" <<'PYEOF'
import json, sys
cmd = "git commit -m 'Generated with Claude Code' " + "-F x " * 20000
json.dump({"tool_name": "Bash", "tool_input": {"command": cmd}}, open(sys.argv[1], "w"))
PYEOF
timed "100 KB of repeated -F denied within 5 s" 5 "$big"
fifo_dir="$(mktemp -d)"; mkfifo "$fifo_dir/ff"
jq -n --arg c "git commit -F ff;" --arg d "$fifo_dir" '{tool_name:"Bash",cwd:$d,tool_input:{command:$c}}' > "$HOME/fifo.json"
timed "named pipe with glued punctuation denied within 5 s, never opened" 5 "$HOME/fifo.json"
jq -n --arg c "git commit -F $fifo_dir/ff" '{tool_name:"Bash",tool_input:{command:("cd /tmp; " + $c + ";")}}' > "$HOME/fifo2.json"
timed "named pipe by absolute path with glued punctuation denied within 5 s" 5 "$HOME/fifo2.json"
rm -rf "$fifo_dir"
# the differential corpus against the pinned copy of the hook as it was on main
diff_out="$(python3 "$here/no-agent-mention-diff.py" 2>&1)"; diff_rc=$?
if [ "$diff_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - differential: $(grep '^corpus:' <<<"$diff_out")"
else fail=$((fail + 1)); echo "FAIL - differential against the pinned baseline hook"; grep -E 'FAIL|passed|^ ' <<<"$diff_out" | sed 's/^/       /'; fi

if [ "${SUITES_RUN_SEPARATELY:-}" != 1 ]; then
# the completion gate suite (its own script; counted here as one result)
cg_out="$(bash "$here/run-completion-gate-tests.sh" 2>&1)"; cg_rc=$?
if [ "$cg_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - completion-gate suite: $(grep '^passed:' <<<"$cg_out")"
else fail=$((fail + 1)); echo "FAIL - completion-gate suite"; grep -E '^FAIL|^passed' <<<"$cg_out" | sed 's/^/       /'; fi

# the merge gate suite (its own script; counted here as one result)
mg_out="$(bash "$here/run-merge-gate-tests.sh" 2>&1)"; mg_rc=$?
if [ "$mg_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - merge-gate suite: $(grep '^passed:' <<<"$mg_out")"
else fail=$((fail + 1)); echo "FAIL - merge-gate suite"; grep -E '^FAIL|^passed' <<<"$mg_out" | sed 's/^/       /'; fi

# the gh-repo helper suite (its own script; counted here as one result)
gr_out="$(bash "$here/run-gh-repo-tests.sh" 2>&1)"; gr_rc=$?
if [ "$gr_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - gh-repo suite: $(tail -1 <<<"$gr_out")"
else fail=$((fail + 1)); echo "FAIL - gh-repo suite"; grep -E '^FAIL|passed' <<<"$gr_out" | sed 's/^/       /'; fi

# the brain-task-sync evidence script suite (its own script; counted here as one result)
bt_out="$(bash "$here/run-brain-task-sync-tests.sh" 2>&1)"; bt_rc=$?
if [ "$bt_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - brain-task-sync suite: $(tail -1 <<<"$bt_out")"
else fail=$((fail + 1)); echo "FAIL - brain-task-sync suite"; grep -E '^FAIL|passed' <<<"$bt_out" | sed 's/^/       /'; fi

fi # nested suites
# --- fallbacks say so on standard error, never on the hook's output ---
# check_err NAME SCRIPT PAYLOAD STDOUT-EXPECT(exact) STDERR-REGEX (empty regex: stderr must be empty)
check_err() {
  local name="$1" script="$2" payload="$3" want="$4" re="$5" out err rc ef; ef="$(mktemp)"
  out="$(printf '%s' "$payload" | $script 2>"$ef")"; rc=$?; err="$(cat "$ef")"; rm -f "$ef"
  if [ "$rc" -eq 0 ] && [ "$out" = "$want" ] && { [ -z "$re" ] && [ -z "$err" ] || { [ -n "$re" ] && grep -qE "$re" <<<"$err"; }; }; then
    pass=$((pass + 1)); echo "ok   - $name"
  else fail=$((fail + 1)); echo "FAIL - $name (rc=$rc out=[$out] err=[$err])"; fi
}
iso="$(mktemp -d)"; mkdir "$iso/hooks"; cp "$(dirname "$pyhook")/no-agent-mention.py" "$iso/hooks/"
cp "$hooks/delegate-gate.sh" "$hooks/_gate-common.sh" "$hooks/_bash-write-check.py" "$iso/"
vm="$(pr 'M="Generated with Claude Code"; git commit -m "$M"')"
check_err "no walker: hook output unchanged and a note on stderr" "python3 $iso/hooks/no-agent-mention.py" "$vm" '{}' 'no-agent-mention: .*walker'
mkdir "$iso/local-hooks"; echo 'raise RuntimeError("broken")' > "$iso/local-hooks/_cmd_dirs.py"
check_err "broken walker: hook output unchanged and a note on stderr" "python3 $iso/hooks/no-agent-mention.py" "$vm" '{}' 'no-agent-mention: .*walker'
check_err "no walker needed: plain commit is silent on stderr" "python3 $iso/hooks/no-agent-mention.py" "$(pr 'git commit -m "fix parser"')" '{}' ''
check_err "working walker: no stderr" "$mention" "$vm" "$(printf '%s' "$vm" | $mention)" ''
check_err "malformed input: allowed with a note" "$mention" 'not json' '{}' 'no-agent-mention: malformed'
check_err "empty input: allowed with a note" "$mention" '' '{}' 'no-agent-mention: malformed'
check_err "no walker: delegate gate allows a variable target with a note" "bash $iso/delegate-gate.sh" "$(bash_payload 'F=/abs/file; echo hi > "$F"')" '' 'delegate-gate: .*walker'
check_err "no walker: delegate gate literal deny has no note" "bash $iso/delegate-gate.sh" "$(bash_payload 'echo hi > /abs/file')" "$(printf '%s' "$(bash_payload 'echo hi > /abs/file')" | bash "$hooks/delegate-gate.sh")" ''
check_err "working walker: delegate gate is silent on stderr" "$gate" "$(bash_payload 'F=$(mktemp); echo hi > "$F"')" '' ''
rm -rf "$iso"


if [ "${SUITES_RUN_SEPARATELY:-}" != 1 ]; then
# the brain-task-reminder hook suite (its own script; counted here as one result)
btr_out="$(bash "$here/run-brain-task-reminder-tests.sh" 2>&1)"; btr_rc=$?
if [ "$btr_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - brain-task-reminder suite: $(tail -1 <<<"$btr_out")"
else fail=$((fail + 1)); echo "FAIL - brain-task-reminder suite"; grep -E '^FAIL|passed' <<<"$btr_out" | sed 's/^/       /'; fi

# the domain hook router suite (its own script; counted here as one result)
hr_out="$(bash "$here/run-hook-router-tests.sh" 2>&1)"; hr_rc=$?
if [ "$hr_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - hook-router suite: $(tail -1 <<<"$hr_out")"
else fail=$((fail + 1)); echo "FAIL - hook-router suite"; grep -E '^FAIL|passed' <<<"$hr_out" | sed 's/^/       /'; fi

# the brain-pr-ask gate suite (its own script; counted here as one result)
bpa_out="$(bash "$here/run-brain-pr-ask-gate-tests.sh" 2>&1)"; bpa_rc=$?
if [ "$bpa_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - brain-pr-ask gate suite: $(tail -1 <<<"$bpa_out")"
else fail=$((fail + 1)); echo "FAIL - brain-pr-ask gate suite"; grep -E '^FAIL|passed' <<<"$bpa_out" | sed 's/^/       /'; fi

# the Craft Stack marker suite (its own script; counted here as one result)
cba_out="$(bash "$here/run-craft-brain-ask-tests.sh" 2>&1)"; cba_rc=$?
if [ "$cba_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - craft-brain-ask suite: $(tail -1 <<<"$cba_out")"
else fail=$((fail + 1)); echo "FAIL - craft-brain-ask suite"; grep -E '^FAIL|passed' <<<"$cba_out" | sed 's/^/       /'; fi

# the pr-wait script suite (its own script; counted here as one result)
pw_out="$(bash "$here/run-pr-wait-tests.sh" 2>&1)"; pw_rc=$?
if [ "$pw_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - pr-wait suite: $(tail -1 <<<"$pw_out")"
else fail=$((fail + 1)); echo "FAIL - pr-wait suite"; grep -E '^FAIL|passed' <<<"$pw_out" | sed 's/^/       /'; fi

# the wt-reap script suite (its own script; counted here as one result)
wr_out="$(bash "$here/run-wt-reap-tests.sh" 2>&1)"; wr_rc=$?
if [ "$wr_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - wt-reap suite: $(tail -1 <<<"$wr_out")"
else fail=$((fail + 1)); echo "FAIL - wt-reap suite"; grep -E '^FAIL|passed' <<<"$wr_out" | sed 's/^/       /'; fi

# the worktree-hygiene skill text suite (its own script; counted here as one result)
ws_out="$(bash "$here/run-worktree-skill-tests.sh" 2>&1)"; ws_rc=$?
if [ "$ws_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - worktree skill suite: $(tail -1 <<<"$ws_out")"
else fail=$((fail + 1)); echo "FAIL - worktree skill suite"; grep -E '^FAIL|passed' <<<"$ws_out" | sed 's/^/       /'; fi
# the checkback tool suite (its own script; counted here as one result)
cbk_out="$(bash "$here/run-checkback-tests.sh" 2>&1)"; cbk_rc=$?
if [ "$cbk_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - checkback suite: $(tail -1 <<<"$cbk_out")"
else fail=$((fail + 1)); echo "FAIL - checkback suite"; grep -E '^FAIL|passed' <<<"$cbk_out" | sed 's/^/       /'; fi

# the pr-land suite (its own script; counted here as one result)
pl_out="$(bash "$here/run-pr-land-tests.sh" 2>&1)"; pl_rc=$?
if [ "$pl_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - pr-land suite: $(tail -1 <<<"$pl_out")"
else fail=$((fail + 1)); echo "FAIL - pr-land suite"; grep -E '^FAIL|passed' <<<"$pl_out" | sed 's/^/       /'; fi

# the handoff-pointer hook suite (its own script; counted here as one result)
hp_out="$(bash "$here/run-handoff-pointer-tests.sh" 2>&1)"; hp_rc=$?
if [ "$hp_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - handoff-pointer suite: $(tail -1 <<<"$hp_out")"
else fail=$((fail + 1)); echo "FAIL - handoff-pointer suite"; grep -E '^FAIL|passed' <<<"$hp_out" | sed 's/^/       /'; fi

# the context-docs-start tool card suite (its own script; counted here as one result)
tc_out="$(bash "$here/run-context-docs-start-tests.sh" 2>&1)"; tc_rc=$?
if [ "$tc_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - context-docs-start tool card suite: $(tail -1 <<<"$tc_out")"
else fail=$((fail + 1)); echo "FAIL - context-docs-start tool card suite"; grep -E '^FAIL|passed' <<<"$tc_out" | sed 's/^/       /'; fi

# the no-google-url-redirect hook suite (its own script; counted here as one result)
ng_out="$(bash "$here/run-no-google-url-redirect-tests.sh" 2>&1)"; ng_rc=$?
if [ "$ng_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - no-google-url-redirect suite: $(tail -1 <<<"$ng_out")"
else fail=$((fail + 1)); echo "FAIL - no-google-url-redirect suite"; grep -E '^FAIL|passed' <<<"$ng_out" | sed 's/^/       /'; fi

# craft-stack-update-check suite (its own script; counted here as one result)
cu_out="$(bash "$here/run-craft-update-check-tests.sh" 2>&1)"; cu_rc=$?
if [ "$cu_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - craft update check suite: $(tail -1 <<<"$cu_out")"
else fail=$((fail + 1)); echo "FAIL - craft update check suite"; grep -E '^FAIL|passed' <<<"$cu_out" | sed 's/^/       /'; fi

# message-display-cap (MessageDisplay) suite (its own script; counted here as one result)
md_out="$(bash "$here/run-message-display-cap-tests.sh" 2>&1)"; md_rc=$?
if [ "$md_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - message-display-cap suite: $(tail -1 <<<"$md_out")"
else fail=$((fail + 1)); echo "FAIL - message-display-cap suite"; grep -E '^FAIL|passed' <<<"$md_out" | sed 's/^/       /'; fi
fi # nested suites
# --- long commands are judged like short ones ---
source "$here/_large-input.sh"
large_base="$(bash_payload '')"
large_gate "long input: delegation gate denies a file write" deny "$gate" "$large_base" "echo hi > somefile"
large_gate "long input: delegation gate denies a test run" deny "$gate" "$large_base" "npm test"
large_gate "long input: delegation gate allows a listing" allow "$gate" "$large_base" "ls -la"
source "$here/_cannot-judge.sh"
large_cwd="$(jq -r .cwd <<<"$large_base")"
pad="$(printf 'git status; %.0s' {1..400})"
check "over the budget: a write inside a wrapper body denied" deny "$gate" "$(bash_payload "${pad}bash -c 'echo hi > somefile'")"
check "over the budget: a test run inside a wrapper body denied" deny "$gate" "$(bash_payload "${pad}bash -c 'npm test'")"
check "over the budget: a listing inside a wrapper body allowed" allow "$gate" "$(bash_payload "${pad}bash -c 'ls'")"
timed_gate "2 MB of words then a file write denied" deny "$hooks/delegate-gate.sh" "$large_cwd" "echo " "git " "; echo hi > somefile"
timed_gate "2 MB of commands then a file write denied" deny "$hooks/delegate-gate.sh" "$large_cwd" "" "true; " "echo hi > somefile"
timed_gate "2 MB harmless line allowed" allow "$hooks/delegate-gate.sh" "$large_cwd" "ls -d " "x " ""
huge="$(mktemp -d)"
python3 -I -c 'import json, sys
for name, extra, command in (("write", {}, "x " * 4_000_000 + "\necho hi > somefile"), ("list", {}, "ls " + "x " * 4_000_000),
                             ("sub", {"agent_id": "a1"}, "x " * 4_000_000 + "\necho hi > somefile")):
    with open(f"{sys.argv[1]}/{name}", "w") as f:
        json.dump({"tool_name": "Bash", "cwd": sys.argv[2], "tool_input": {"command": command}, **extra}, f)' "$huge" "$large_cwd"
judge_case "oversized: a main-session file write denied" deny "$huge/write" timeout 30 bash "$hooks/delegate-gate.sh"
judge_case "oversized: a listing allowed" allow "$huge/list" timeout 30 bash "$hooks/delegate-gate.sh"
judge_case "oversized: a subagent is unaffected" allow "$huge/sub" timeout 30 bash "$hooks/delegate-gate.sh"
judge_case "oversized: switched off, allowed" allow "$huge/write" env CLAUDE_DELEGATE_GATE=off timeout 30 bash "$hooks/delegate-gate.sh"
if jq -e '.hookSpecificOutput.permissionDecisionReason | test("too large to check.*in a file")' >/dev/null 2>&1 < <(timeout 30 bash "$hooks/delegate-gate.sh" <"$huge/write"); then
  pass=$((pass + 1)); echo "ok   - oversized: the reason says to use a file"
else fail=$((fail + 1)); echo "FAIL - oversized: the reason does not say to use a file"; fi
# the second checker gets what is left of the gate's deadline (stand-in checkers: one slow, one reporting)
cp "$hooks/delegate-gate.sh" "$hooks/_gate-common.sh" "$huge/"
printf 'import time\ntime.sleep(3)\n' >"$huge/_bash-write-check.py"
printf 'import os\nprint("left=" + os.environ.get("CLAUDE_GATE_DEADLINE", "none"))\n' >"$huge/_bash-checks-check.py"
out="$(printf '%s' "$(bash_payload 'npm test > log')" | env -u CLAUDE_GATE_DEADLINE bash "$huge/delegate-gate.sh" 2>/dev/null)"
if jq -e '.hookSpecificOutput.permissionDecisionReason | test("left=[12]$")' >/dev/null 2>&1 <<<"$out"; then
  pass=$((pass + 1)); echo "ok   - the two checkers share one deadline"
else fail=$((fail + 1)); echo "FAIL - the two checkers do not share a deadline: $out"; fi
rm -rf "$huge"


echo
if [ "${SUITES_RUN_SEPARATELY:-}" != 1 ]; then
setup_out="$(bash "$here/../../../../tests/run-setup-agent-configs-tests.sh" 2>&1)"; setup_rc=$?
if [ "$setup_rc" -eq 0 ]; then pass=$((pass + 1)); echo "ok   - setup migration suite: $(tail -1 <<<"$setup_out")"
else fail=$((fail + 1)); echo "FAIL - setup migration suite"; grep -E '^FAIL|passed' <<<"$setup_out"; fi

fi # nested suites
echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
