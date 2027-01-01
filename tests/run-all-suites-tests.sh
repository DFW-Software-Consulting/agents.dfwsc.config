#!/usr/bin/env bash
# Tests for tests/ci/run-all.py, the local run of every suite CI runs, through its
# exit code and output and through run-checks.sh --dir with its stamp. Every case
# uses a fixture repository with tiny suites, so the real suites are never called.
# Needs bash, git, jq, node, python3 and gh.
# shellcheck disable=SC2015,SC2016  # the ok/bad pattern and fixture text in single quotes are intended
set -uo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp/home"; mkdir -p "$HOME"
export GIT_CONFIG_GLOBAL="$HOME/gitconfig" GIT_CONFIG_NOSYSTEM=1
git config --global user.name t; git config --global user.email t@example.invalid
unset GITHUB_STEP_SUMMARY SUITE_NAME SUITES_RUN_SEPARATELY CHECK_SUITES_JOBS CLAUDE_CHECKS_TIMEOUT CLAUDE_CHECKS_REUSE CLAUDE_CHECKS_ENGINE
pass=0; fail=0
ok()  { pass=$((pass + 1)); echo "ok   - $1"; }
bad() { fail=$((fail + 1)); echo "FAIL - $1${2:+ ($2)}"; }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected '$2', got '$3'"; fi; }
has() { case "$(cat "$tmp/out")" in *"$2"*) ok "$1" ;; *) bad "$1" "no '$2' in: $(tail -n 8 "$tmp/out")" ;; esac; }

hooktests=ai-code-agents/claude/local-hooks/tests
good='echo "passed: 1  failed: 0"'
put() { mkdir -p "$(dirname "$1/$2")"; printf '%s\n' "${3:-}" > "$1/$2"; }
# newrepo: a fixture holding this repo's check list, CI scripts and workflow.
newrepo() {
  local d; d="$(mktemp -d "$tmp/fx.XXXXXX")"
  git init -q "$d"; mkdir -p "$d/tests" "$d/.claude" "$d/.github/workflows"
  cp -r "$root/tests/ci" "$d/tests/ci"; rm -rf "$d/tests/ci/__pycache__"
  cp "$root/.claude/git-checks" "$d/.claude/"
  cp "$root/.github/workflows/ci.yml" "$d/.github/workflows/"
  printf '%s' "$d"
}
commit() { git -C "$1" add -A; git -C "$1" commit -qm fixture; }
all() { python3 "$1/tests/ci/run-all.py" > "$tmp/out" 2>&1; }

# ---- through run-checks.sh: what a push is judged on ------------------------
checks() { bash "$root/ai-code-agents/claude/local-hooks/run-checks.sh" --dir "$1" > "$tmp/out" 2>/dev/null; }
stamp_status() { jq -r .status "$1/.git/claude-checks/$(git -C "$1" rev-parse HEAD).json" 2>/dev/null; }
r="$(newrepo)"; put "$r" "$hooktests/run-tests.sh" "$good"
put "$r" "$hooktests/run-repo-hygiene-tests.sh" 'echo "FAIL - broken table"; echo "passed: 0  failed: 1"; exit 1'; commit "$r"
checks "$r"; check "run-checks: a failing hygiene suite fails the local check" 1 "$?"
check "run-checks: and the stamp says failed" failed "$(stamp_status "$r")"
r="$(newrepo)"; put "$r" "$hooktests/run-tests.sh" "$good"
put "$r" tests/opencode_wiring_test.py 'import unittest
class T(unittest.TestCase):
    def test_a(self): self.assertEqual(1, 2)'; commit "$r"
checks "$r"; check "run-checks: a failing suite outside the hook folder fails the local check" 1 "$?"
check "run-checks: and the stamp says failed (wiring)" failed "$(stamp_status "$r")"
r="$(newrepo)"; put "$r" "$hooktests/run-tests.sh" "$good"; commit "$r"
checks "$r"; check "run-checks: every suite passing passes the local check" 0 "$?"
check "run-checks: and the stamp says passed" passed "$(stamp_status "$r")"

# ---- the runner -------------------------------------------------------------
r="$(newrepo)"
put "$r" a/run-alpha-tests.sh 'echo run >> "$(dirname "$0")/count"; echo "passed: 1  failed: 0"'
put "$r" b/run-beta-tests.sh 'echo "FAIL - the beta thing"; echo "passed: 0  failed: 1"; exit 1'
put "$r" n/x.test.mjs "import test from 'node:test';
test('one', () => {});"
all "$r"; check "runner: one failing suite among passing ones exits 1" 1 "$?"
has "runner: a line for a passing suite" "ok   - alpha"
has "runner: a line for a failing suite" "FAIL - beta"
has "runner: the failing output is shown" "FAIL - the beta thing"
has "runner: a node suite runs too" "ok   - n-node"
has "runner: the last line names what failed" "failed suites: beta"
check "runner: a suite runs once" 1 "$(wc -l < "$r/a/count" | tr -d ' ')"
rm "$r/b/run-beta-tests.sh"; all "$r"; check "runner: all passing exits 0" 0 "$?"
put "$r" c/run-zero-tests.sh 'exit 0'; all "$r"; check "runner: a suite that ran no test fails, as in CI" 1 "$?"; rm "$r/c/run-zero-tests.sh"
put "$r" c/run-env-tests.sh '[ -z "${CLAUDE_FIXTURE:-}" ] && [ "$SUITES_RUN_SEPARATELY" = 1 ] || exit 1; echo "passed: 1  failed: 0"'
CLAUDE_FIXTURE=1 python3 "$r/tests/ci/run-all.py" > "$tmp/out" 2>&1
check "runner: session variables are not passed to suites, and run-tests.sh is told not to nest" 0 "$?"

r="$(newrepo)"; all "$r"; rc=$?; check "runner: no suite at all exits non-zero" 1 "$rc"
has "runner: and says so" "no test suites"
printf '#!/usr/bin/env bash\necho "[]"\n' > "$r/tests/ci/list-suites.sh"
all "$r"; check "runner: an empty list with exit 0 still fails" 1 "$?"
has "runner: and says the list is empty" "suite list is empty"

r="$(newrepo)"; put "$r" a/run-alpha-tests.sh "$good"
rm "$r/tests/ci/run-suite.sh"; all "$r"; check "runner: a suite that cannot start fails" 1 "$?"
has "runner: and is named" "failed suites: alpha"
if [ "$(id -u)" != 0 ]; then
  r="$(newrepo)"; put "$r" a/run-alpha-tests.sh "$good"; chmod 000 "$r/a/run-alpha-tests.sh"
  all "$r"; check "runner: an unreadable suite file fails" 1 "$?"
  chmod 644 "$r/a/run-alpha-tests.sh"
fi

# a tool CI has and this machine lacks
r="$(newrepo)"; put "$r" a/run-alpha-tests.sh "$good"
mkdir "$tmp/bin"; for t in bash git node python3 gh; do ln -s "$(command -v "$t")" "$tmp/bin/$t"; done
PATH="$tmp/bin" "$tmp/bin/python3" "$r/tests/ci/run-all.py" > "$tmp/out" 2>&1
check "runner: a missing tool fails" 1 "$?"
has "runner: and names the tool" "missing tool: jq"
sed -i -E 's/node-version: [0-9]+/node-version: 999/' "$r/.github/workflows/ci.yml"
all "$r"; check "runner: a node older than CI's fails" 1 "$?"
has "runner: and says which version CI uses" "999"

# run-tests.sh runs other suites by hand; under the runner each of those has to be skipped
unguarded="$(awk '/^if \[ "\$\{SUITES_RUN_SEPARATELY:-\}" != 1 \]; then/ {g = 1; next} g && /^fi # nested suites$/ {g = 0; next}
  !g && /^[a-z_]+_out="\$\(bash .*-tests\.sh/' "$root/$hooktests/run-tests.sh")"
check "run-tests.sh: every nested suite call is skipped under the runner" "" "$unguarded"

echo
echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
