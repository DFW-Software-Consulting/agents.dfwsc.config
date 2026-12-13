#!/usr/bin/env bash
# Tests for the CI scripts (tests/ci/list-suites.sh, run-suite.sh, summary.sh) and
# the invariants of .github/workflows/ci.yml. Every script runs from a fixture
# repository that holds a copy of the scripts and tiny fixture suites, so this
# file never calls the real suites (it is itself found by suite discovery).
# Needs bash, git, jq, node and python3.
# shellcheck disable=SC2015,SC2016  # the ok/bad pattern and fixture text in single quotes are intended
set -uo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
unset GITHUB_STEP_SUMMARY NEEDS_JSON SUITE_NAME
pass=0; fail=0
ok()  { pass=$((pass + 1)); echo "ok   - $1"; }
bad() { fail=$((fail + 1)); echo "FAIL - $1${2:+ ($2)}"; }
# check DESCRIPTION EXPECTED ACTUAL
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected '$2', got '$3'"; fi; }

# newrepo: print the path of a fresh fixture repository holding the CI scripts.
newrepo() {
  local d; d="$(mktemp -d "$tmp/fx.XXXXXX")"
  mkdir -p "$d/tests/ci"; git init -q "$d"
  cp "$root"/tests/ci/*.sh "$d/tests/ci/"
  printf '%s' "$d"
}
# put REPO PATH [CONTENT]: write a fixture file.
put() { mkdir -p "$(dirname "$1/$2")"; printf '%s\n' "${3:-}" > "$1/$2"; }
ls_json() { bash "$1/tests/ci/list-suites.sh" 2>"$tmp/ls.err"; }

# ---- list-suites.sh -------------------------------------------------------
r="$(newrepo)"
out="$(ls_json "$r")"; check "list-suites: a repo with no suite exits non-zero" 1 "$?"
put "$r" a/tests/run-alpha-tests.sh 'exit 0'
out="$(ls_json "$r")"; rc=$?
check "list-suites: one suite found, exit 0" 0 "$rc"
check "list-suites: shell suite name, kind and path" 'alpha shell a/tests/run-alpha-tests.sh' \
  "$(printf '%s' "$out" | jq -r '.[] | "\(.name) \(.kind) \(.path)"')"
put "$r" b/run-beta-tests.sh 'exit 0'   # a new file, no other edit, not even git add
check "list-suites: a new run-*-tests.sh is discovered with no other edit" 'alpha beta' \
  "$(ls_json "$r" | jq -r '[.[].name] | join(" ")')"
put "$r" run-tests.sh 'exit 0'
check "list-suites: run-tests.sh is a suite" run-tests "$(ls_json "$r" | jq -r '.[] | select(.path == "run-tests.sh") | .name')"
put "$r" t/x.test.mjs ''; put "$r" t/y.test.mjs ''; put "$r" u/test/z.test.mjs ''
check "list-suites: one node suite per directory" 't-node node t
u-node node u/test' \
  "$(ls_json "$r" | jq -r '.[] | select(.kind == "node") | "\(.name) \(.kind) \(.path)"')"
put "$r" tests/foo_test.py ''; put "$r" other/bar_test.py ''; put "$r" a/SKILL.test.ts ''; put "$r" notes/run-foo.sh ''
check "list-suites: tests/*_test.py found; other python files, .test.ts and non-suite scripts are not" 'foo-py python tests/foo_test.py' \
  "$(ls_json "$r" | jq -r '.[] | select(.kind == "python") | "\(.name) \(.kind) \(.path)"')"
check "list-suites: .test.ts and notes/run-foo.sh are not listed" 0 "$(ls_json "$r" | jq '[.[] | select(.path | test("SKILL|run-foo"))] | length')"
rm -f "$r/run-tests.sh"
r2="$(newrepo)"; put "$r2" one/run-dup-tests.sh 'exit 0'; put "$r2" two/run-dup-tests.sh 'exit 0'
out="$(ls_json "$r2")"; check "list-suites: two suites with one name exit non-zero" 1 "$?"
case "$(cat "$tmp/ls.err")" in *dup*) ok "list-suites: the collision message names the suite" ;; *) bad "list-suites: collision message" "$(cat "$tmp/ls.err")" ;; esac
r3="$(newrepo)"; put "$r3" 'we ird/run-a-tests.sh' 'exit 0'
out="$(ls_json "$r3")"; check "list-suites: a path with a space (matrix-unsafe) exits non-zero" 1 "$?"
r4="$(newrepo)"; put "$r4" gone/run-gone-tests.sh 'exit 0'; git -C "$r4" add gone; rm -r "$r4/gone"; put "$r4" run-here-tests.sh 'exit 0'
check "list-suites: a tracked file deleted from the work tree is not listed" here "$(ls_json "$r4" | jq -r '[.[].name] | join(" ")')"
out="$(ls_json "$root")"; rc=$?
check "list-suites: the real repository lists suites" 0 "$rc"
check "list-suites: the real list has this file, run-tests.sh, the setup suite, omp and OpenCode" 5 \
  "$(printf '%s' "$out" | jq '[.[] | select(.path | IN("tests/run-ci-scripts-tests.sh", "ai-code-agents/claude/local-hooks/tests/run-tests.sh", "tests/run-setup-agent-configs-tests.sh", "ai-code-agents/omp/test", "ai-code-agents/opencode/test"))] | length')"
check "list-suites: the real list has unique names" 0 "$(printf '%s' "$out" | jq '[.[].name] | length - (unique | length)')"

# ---- run-suite.sh ---------------------------------------------------------
rs() { # rs REPO KIND PATH: run, keep output in $tmp/rs.out and the summary in $tmp/step.md
  : > "$tmp/step.md"
  GITHUB_STEP_SUMMARY="$tmp/step.md" SUITE_NAME="${SUITE:-fixture}" bash "$1/tests/ci/run-suite.sh" "$2" "$3" > "$tmp/rs.out" 2>&1
}
r="$(newrepo)"
put "$r" s/run-pass-tests.sh 'echo "ok   - one"; echo "ok   - two"; echo "passed: 2  failed: 0"'
rs "$r" shell s/run-pass-tests.sh; check "run-suite: a passing shell suite exits 0" 0 "$?"
grep -q 'passed: 2' "$tmp/rs.out" && ok "run-suite: the suite output is streamed" || bad "run-suite: output not streamed"
grep -q '^| pass | 2 | 0 | 0 |$' "$tmp/step.md" && ok "run-suite: summary row has result and pass/fail/skip counts" || bad "run-suite: summary row" "$(cat "$tmp/step.md")"
grep -q '^### fixture$' "$tmp/step.md" && ok "run-suite: summary carries the suite name" || bad "run-suite: summary name"
put "$r" s/run-fail-tests.sh 'echo "ok   - one"; echo "FAIL - two"; echo "passed: 1  failed: 1"; exit 3'
rs "$r" shell s/run-fail-tests.sh; check "run-suite: a failing suite's exit code (3) survives the tee" 3 "$?"
grep -q '^| fail | 1 | 1 | 0 |$' "$tmp/step.md" && ok "run-suite: failing suite is reported as fail with counts" || bad "run-suite: fail row" "$(cat "$tmp/step.md")"
put "$r" s/run-silent-fail-tests.sh 'exit 1'
rs "$r" shell s/run-silent-fail-tests.sh; check "run-suite: a suite that exits 1 without output fails" 1 "$?"
put "$r" s/run-skip-tests.sh 'echo "ok   - a"; echo "skip - no thing here"; echo "skip - no thing here"; echo "skip - other | <b>x</b> `y`"; echo "5 passed, 0 failed"'
rs "$r" shell s/run-skip-tests.sh; check "run-suite: a suite with skips exits 0" 0 "$?"
grep -q '^| pass | 5 | 0 | 3 |$' "$tmp/step.md" && ok "run-suite: skip count lands in the summary" || bad "run-suite: skip count" "$(cat "$tmp/step.md")"
grep -q '^| 2 | no thing here |$' "$tmp/step.md" && ok "run-suite: a skip reason appears with its count" || bad "run-suite: skip reason" "$(cat "$tmp/step.md")"
row="$(grep 'other' "$tmp/step.md")"
check "run-suite: a reason with a pipe, tags and a backtick keeps the table row at three pipes" 3 "$(printf '%s' "$row" | tr -cd '|' | wc -c | tr -d ' ')"
case "$row" in *'<'*|*'`'*) bad "run-suite: raw tag or backtick left in the row" "$row" ;; *) ok "run-suite: raw tags and backticks are escaped in the row" ;; esac
put "$r" s/run-exit0-failed-tests.sh 'echo "ok   - one"; echo "FAIL - two"; echo "passed: 3  failed: 1"; exit 0'
rs "$r" shell s/run-exit0-failed-tests.sh; check "run-suite: a shell suite that exits 0 but prints a non-zero failed count fails" 1 "$?"
grep -q '^| fail (reported failures) | 3 | 1 | 0 |$' "$tmp/step.md" && ok "run-suite: the exit-0 suite with failures is reported as fail in the summary" || bad "run-suite: exit-0 failed summary" "$(cat "$tmp/step.md")"
put "$r" s/run-exit0-zero-tests.sh 'echo "bash: lib.sh: No such file or directory"; exit 0'
rs "$r" shell s/run-exit0-zero-tests.sh; check "run-suite: a shell suite that exits 0 and ran zero tests fails" 1 "$?"
grep -q 'zero tests' "$tmp/rs.out" && ok "run-suite: the zero-test shell failure says so" || bad "run-suite: shell zero-test message"
grep -q '^| fail (zero tests) | 0 | 0 | 0 |$' "$tmp/step.md" && ok "run-suite: the zero-test shell suite is reported as fail in the summary" || bad "run-suite: shell zero-test summary" "$(cat "$tmp/step.md")"
put "$r" s/run-exit0-zero-count-tests.sh 'echo "0 passed, 0 failed"; exit 0'
rs "$r" shell s/run-exit0-zero-count-tests.sh; check "run-suite: a shell suite that prints 0 passed and exits 0 fails" 1 "$?"
put "$r" s/run-env-tests.sh '
[ "$HOME" != "$REAL_HOME" ] && [ -z "$(ls -A "$HOME")" ] || { echo "FAIL - home not empty or not isolated"; exit 1; }
[ -d "$TMPDIR" ] && [ "$TMPDIR" != "$OUTER_TMP" ] || { echo "FAIL - TMPDIR not private"; exit 1; }
[ "$PUBLIC_TEXT_GATE_NO_NETWORK" = 1 ] || { echo "FAIL - network switch not set"; exit 1; }
[ "$(pwd -P)" = "$EXPECT_ROOT" ] || { echo "FAIL - not run from the root"; exit 1; }
echo "$HOME" > "$OUTER_TMP/seen-home"; echo "passed: 1  failed: 0"'
mkdir "$tmp/outer-tmp"
REAL_HOME="$HOME" OUTER_TMP="$tmp/outer-tmp" EXPECT_ROOT="$(cd "$r" && pwd -P)" TMPDIR="$tmp/outer-tmp" rs "$r" shell s/run-env-tests.sh
check "run-suite: the suite sees an empty private HOME, its own TMPDIR, the network switch and the repo root" 0 "$?"
[ ! -e "$(cat "$tmp/outer-tmp/seen-home" 2>/dev/null || echo /nonexistent)" ] && ok "run-suite: its temporary HOME is removed afterwards" || bad "run-suite: temporary HOME left behind"
check "run-suite: no temporary directory is left in TMPDIR" "seen-home" "$(ls "$tmp/outer-tmp")"
rs "$r" shell s/missing.sh; check "run-suite: a missing path exits 2" 2 "$?"
rs "$r" ruby s/run-pass-tests.sh; check "run-suite: an unknown kind exits 2" 2 "$?"
bash "$r/tests/ci/run-suite.sh" shell s/run-pass-tests.sh >/dev/null 2>&1; check "run-suite: works without GITHUB_STEP_SUMMARY" 0 "$?"

# node
put "$r" nz/empty.test.mjs '// registers no test'
rs "$r" node nz; check "run-suite: a node suite that ran zero tests fails" 1 "$?"
grep -q 'zero tests' "$tmp/rs.out" && ok "run-suite: the zero-test failure says so" || bad "run-suite: zero-test message"
grep -q '^| fail (zero tests) | 0 | 0 | 0 |$' "$tmp/step.md" && ok "run-suite: the zero-test node suite is reported as fail in the summary" || bad "run-suite: zero-test summary" "$(cat "$tmp/step.md")"
put "$r" nk/a.test.mjs "import test from 'node:test';
test('one', () => {});
test('two', () => {});
test('three', { skip: 'needs the thing' }, () => {});
test('four', { skip: 'needs the thing' }, () => {});"
rs "$r" node nk; check "run-suite: a node suite with passing and skipped tests exits 0" 0 "$?"
grep -q '^| pass | 2 | 0 | 2 |$' "$tmp/step.md" && ok "run-suite: node skip count lands in the summary" || bad "run-suite: node counts" "$(cat "$tmp/step.md")"
grep -q '^| 2 | needs the thing |$' "$tmp/step.md" && ok "run-suite: node skip reason appears with its count" || bad "run-suite: node reason" "$(cat "$tmp/step.md")"
put "$r" na/a.test.mjs "import test from 'node:test';
test('one', { skip: 'needs the thing' }, () => {});"
rs "$r" node na; check "run-suite: a node suite where every test is skipped fails" 1 "$?"
grep -q '^| fail (all skipped) | 0 | 0 | 1 |$' "$tmp/step.md" && ok "run-suite: the all-skipped node suite is reported as fail in the summary" || bad "run-suite: node all-skipped summary" "$(cat "$tmp/step.md")"
put "$r" nf/a.test.mjs "import test from 'node:test';
import assert from 'node:assert';
test('one', () => {});
test('two', () => { assert.equal(1, 2); });"
rs "$r" node nf; check "run-suite: a failing node suite exits non-zero" 1 "$?"
put "$r" nm/a.test.mjs "import test from 'node:test';
test('one', () => {});"
put "$r" nm/b.test.mjs '// registers no test'
rs "$r" node nm; check "run-suite: an empty file next to a real test does not count as a test or fail the suite" 0 "$?"
grep -q '^| pass | 1 | 0 | 0 |$' "$tmp/step.md" && ok "run-suite: the empty file is not counted" || bad "run-suite: empty file counted" "$(cat "$tmp/step.md")"

# python
put "$r" tests/empty_test.py 'import unittest
class T(unittest.TestCase):
    pass'
rs "$r" python tests/empty_test.py; rc=$?; [ "$rc" -ne 0 ] && ok "run-suite: a python suite that ran zero tests fails (exit $rc)" || bad "run-suite: a python suite that ran zero tests passed"
grep -q '^| fail (zero tests) |' "$tmp/step.md" && ok "run-suite: the zero-test python suite is reported as fail in the summary" || bad "run-suite: python zero summary" "$(cat "$tmp/step.md")"
put "$r" tests/mix_test.py 'import unittest
class T(unittest.TestCase):
    def test_a(self): pass
    def test_b(self): pass
    @unittest.skip("needs the thing")
    def test_c(self): pass
if __name__ == "__main__":
    unittest.main()'
rs "$r" python tests/mix_test.py; check "run-suite: a python suite with passing and skipped tests exits 0" 0 "$?"
grep -q '^| pass | 2 | 0 | 1 |$' "$tmp/step.md" && ok "run-suite: python counts land in the summary" || bad "run-suite: python counts" "$(cat "$tmp/step.md")"
grep -q '^| 1 | needs the thing |$' "$tmp/step.md" && ok "run-suite: python skip reason appears with its count" || bad "run-suite: python reason" "$(cat "$tmp/step.md")"
put "$r" tests/allskip_test.py 'import unittest
class T(unittest.TestCase):
    @unittest.skip("needs the thing")
    def test_a(self): pass'
rs "$r" python tests/allskip_test.py; check "run-suite: a python suite where every test is skipped fails" 1 "$?"
put "$r" tests/red_test.py 'import unittest
class T(unittest.TestCase):
    def test_a(self): self.assertEqual(1, 2)'
rs "$r" python tests/red_test.py; check "run-suite: a failing python suite exits non-zero" 1 "$?"
grep -q '^| fail | 0 | 1 | 0 |$' "$tmp/step.md" && ok "run-suite: python failure counts land in the summary" || bad "run-suite: python fail counts" "$(cat "$tmp/step.md")"

# ---- summary.sh -----------------------------------------------------------
sm() { NEEDS_JSON="$1" bash "$root/tests/ci/summary.sh" > "$tmp/sm.out" 2>&1; }
sm '{"discover":{"result":"success"},"suite":{"result":"success"}}'; check "summary: every job success exits 0" 0 "$?"
grep -q '^suite: success$' "$tmp/sm.out" && ok "summary: prints each job's result" || bad "summary: output" "$(cat "$tmp/sm.out")"
for v in failure cancelled skipped; do
  sm "{\"discover\":{\"result\":\"success\"},\"suite\":{\"result\":\"$v\"}}"; check "summary: a $v job exits non-zero" 1 "$?"
done
grep -q '^suite: skipped$' "$tmp/sm.out" && ok "summary: prints a non-success result too" || bad "summary: non-success output"
sm '{"suite":{"result":"success "}}'; check "summary: a result that is not exactly success exits non-zero" 1 "$?"
sm '{"suite":{"result":"Success"}}'; check "summary: Success (wrong case) exits non-zero" 1 "$?"
sm '{}'; check "summary: no jobs exits non-zero" 1 "$?"
sm '[]'; check "summary: a JSON array exits non-zero" 1 "$?"
sm '{"suite":{}}'; check "summary: a job without a result exits non-zero" 1 "$?"
sm '{"suite":"success"}'; check "summary: a job that is not an object exits non-zero" 1 "$?"
sm '{"suite":{"result":'; check "summary: malformed JSON exits non-zero" 1 "$?"
sm ''; check "summary: empty input exits non-zero" 1 "$?"
env -u NEEDS_JSON bash "$root/tests/ci/summary.sh" >/dev/null 2>&1; check "summary: missing NEEDS_JSON exits non-zero" 1 "$?"
: > "$tmp/step.md"; GITHUB_STEP_SUMMARY="$tmp/step.md" NEEDS_JSON='{"a":{"result":"success"},"b":{"result":"failure"}}' bash "$root/tests/ci/summary.sh" >/dev/null 2>&1
grep -q '^| b | failure |$' "$tmp/step.md" && ok "summary: results are added to the step summary" || bad "summary: step summary" "$(cat "$tmp/step.md")"

# ---- workflow invariants --------------------------------------------------
# wf_problems FILE: print one line per violated invariant.
wf_problems() {
  local f="$1"
  grep -qE '^  pull_request:' "$f" || echo "no pull_request trigger"
  grep -q 'pull_request_target' "$f" && echo "uses pull_request_target"
  grep -q 'secrets\.' "$f" && echo "references secrets"
  awk '/^permissions:/ {p = 1; next} p && /^  contents: read$/ {found = 1} /^[a-z]/ && !/^permissions:/ {p = 0} END {exit !found}' "$f" || echo "no top-level permissions: contents: read"
  grep -qE '^concurrency:' "$f" && grep -q 'cancel-in-progress: true' "$f" || echo "no cancelling concurrency group"
  local u
  while IFS= read -r u; do
    printf '%s\n' "$u" | grep -qE 'uses: [^@ ]+@[0-9a-f]{40}( #.*)?$' || echo "action not pinned to a full SHA: $u"
  done < <(grep -E '^[[:space:]]*-?[[:space:]]*uses:' "$f")
  grep -E '^[[:space:]]*-?[[:space:]]*uses:' "$f" | grep -qv 'uses: actions/' && echo "a third-party action"
  [ "$(grep -c 'uses: actions/checkout@' "$f")" -eq "$(grep -c 'persist-credentials: false' "$f")" ] || echo "a checkout keeps credentials"
  # per job: id, timeout-minutes, and run scripts without ${{ }}
  awk '
    /^jobs:/ {injobs = 1; next}
    injobs && /^[^ #]/ {injobs = 0}
    injobs && /^  [A-Za-z0-9_-]+:/ {job = $1; sub(":", "", job); jobs[++nj] = job; next}
    injobs && job != "" && /^    timeout-minutes: [0-9]+$/ {t[job] = 1}
    injobs && job != "" {
      if (match($0, /^ *(- )?run:/)) { ind = RLENGTH; inrun = 1; if ($0 ~ /\$\{\{/) print "inline expression in a run script of " job; next }
      if (inrun) { match($0, /^ */); if (RLENGTH <= ind - 6 || ($0 !~ /^ *$/ && RLENGTH < 8)) inrun = 0; else if ($0 ~ /\$\{\{/) print "inline expression in a run script of " job }
    }
    END { for (i = 1; i <= nj; i++) if (!t[jobs[i]]) print "job without timeout-minutes: " jobs[i] }' "$f"
  # the summary job: needs every other job, if: always()
  local jobs j
  jobs="$(awk '/^jobs:/ {i = 1; next} i && /^[^ #]/ {i = 0} i && /^  [A-Za-z0-9_-]+:/ {sub(":", "", $1); print $1}' "$f")"
  echo "$jobs" | grep -qx summary || { echo "no summary job"; return; }
  local block needs
  block="$(awk '/^  summary:/ {s = 1; next} s && /^  [A-Za-z0-9_-]+:/ {s = 0} s' "$f")"
  printf '%s\n' "$block" | grep -qE '^    if: always\(\)$' || echo "summary job lacks if: always()"
  printf '%s\n' "$block" | grep -qE '^    name: ci-summary$' || echo "summary job is not named ci-summary"
  needs="$(printf '%s\n' "$block" | sed -nE 's/^    needs: *\[(.*)\] *$/\1/p' | tr -d ' ' | tr ',' '\n')"
  for j in $jobs; do
    [ "$j" = summary ] && continue
    printf '%s\n' "$needs" | grep -qx "$j" || echo "summary does not need $j"
  done
}
wf="$root/.github/workflows/ci.yml"
if [ -f "$wf" ]; then
  p="$(wf_problems "$wf")"; check "workflow: ci.yml meets every invariant" "" "$p"
  mutate() { # mutate DESCRIPTION SED-EXPRESSION EXPECTED-PROBLEM-SUBSTRING
    sed -E "$2" "$wf" > "$tmp/mut.yml"
    local out; out="$(wf_problems "$tmp/mut.yml")"
    case "$out" in *"$3"*) ok "workflow: the checker catches $1" ;; *) bad "workflow: checker misses $1" "$out" ;; esac
  }
  mutate "a tag instead of a full SHA" '0,/(uses: actions\/checkout@)[0-9a-f]{40}/s//\1v7/' "not pinned"
  mutate "a short SHA" '0,/(uses: actions\/checkout@)[0-9a-f]{40}/s//\13d3c42e/' "not pinned"
  mutate "pull_request_target" 's/^  pull_request:/  pull_request_target:/' "pull_request_target"
  mutate "a secret reference" 's/NEEDS_JSON: \$\{\{ toJSON\(needs\) \}\}/NEEDS_JSON: ${{ secrets.TOKEN }}/' "secrets"
  mutate "a missing timeout" '0,/^    timeout-minutes: 30$/{/^    timeout-minutes: 30$/d}' "without timeout-minutes"
  mutate "a summary that no longer needs the suite job" 's/^    needs: \[discover, suite\]$/    needs: [discover]/' "does not need suite"
  mutate "a summary without if: always()" '/^    if: always\(\)$/d' "if: always"
  mutate "write permission" 's/^  contents: read$/  contents: write/' "permissions"
  mutate "an inline expression in a run script" 's/run: bash tests\/ci\/run-suite.sh .*/run: bash tests\/ci\/run-suite.sh ${{ matrix.path }}/' "inline expression"
  mutate "a third-party action" '0,/(uses: )actions\/setup-node/s//\1someone\/setup-node/' "third-party"
  mutate "a missing credential setting" '0,/persist-credentials: false/{/persist-credentials: false/d}' "credentials"
else
  bad "workflow: .github/workflows/ci.yml is missing"
fi

echo
echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
