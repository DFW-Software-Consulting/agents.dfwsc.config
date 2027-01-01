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
unset GITHUB_STEP_SUMMARY SUITE_NAME SUITES_RUN_SEPARATELY CHECK_SUITES_JOBS CHECK_SUITES_TIMEOUT CLAUDE_CHECKS_TIMEOUT CLAUDE_CHECKS_REUSE CLAUDE_CHECKS_ENGINE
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

# a listing that dies partway must not pass with the suites it got to
r="$(newrepo)"; put "$r" a/run-alpha-tests.sh "$good"; put "$r" b/run-beta-tests.sh "$good"
mkdir "$tmp/deadgit"; printf '#!/usr/bin/env bash\nfor a in "$@"; do [ "$a" = ls-files ] && { echo a/run-alpha-tests.sh; exit 128; }; done\nexec %q "$@"\n' "$(command -v git)" > "$tmp/deadgit/git"; chmod +x "$tmp/deadgit/git"
PATH="$tmp/deadgit:$PATH" bash "$r/tests/ci/list-suites.sh" > "$tmp/out" 2>&1; check "list-suites: a git listing that fails partway exits non-zero" 1 "$?"
PATH="$tmp/deadgit:$PATH" python3 "$r/tests/ci/run-all.py" > "$tmp/out" 2>&1; check "runner: and the run fails" 1 "$?"

# a suite that hits the time limit is named
# slow REPO NAME SECONDS: a suite that records its start and its child's pid, then sleeps.
slow() { put "$1" "$2/run-$2-tests.sh" "echo $2 >> '$1.started'; sleep $3 & echo \$! >> '$1.pids'; wait \$!; echo 'passed: 1  failed: 0'"; }
alive() { local p n=0; while read -r p; do kill -0 "$p" 2>/dev/null && n=$((n + 1)); done < "$1"; echo "$n"; }
r="$(newrepo)"; slow "$r" slowone 8; put "$r" a/run-alpha-tests.sh "$good"
CLAUDE_CHECKS_TIMEOUT=5 python3 "$r/tests/ci/run-all.py" > "$tmp/out" 2>&1; check "runner: a run past the time limit fails" 1 "$?"
has "runner: and names the suite that was still running, with its time" "TIMEOUT - slowone (after "
check "runner: and stops that suite" 0 "$(alive "$r.pids")"
put "$r" c/run-own-tests.sh 'exit 124'; rm -r "$r/slowone"; all "$r"
has "runner: a suite that exits 124 is reported as timed out" "FAIL - own (timed out, exit 124, "

# Ctrl-C or a TERM from a terminal reaches the whole process group: nothing new
# starts and no suite is left running
for sig in INT TERM; do
  r="$(newrepo)"; for n in one three two four; do slow "$r" "$n" 5; done
  # own process group, and SIGINT back to its default (a script's background job ignores it)
  CHECK_SUITES_JOBS=2 python3 -c 'import os, signal, sys; os.setsid(); signal.signal(signal.SIGINT, signal.SIG_DFL); os.execvp("python3", ["python3", sys.argv[1]])' "$r/tests/ci/run-all.py" > "$tmp/out" 2>&1 &
  runner=$!
  for _ in $(seq 100); do [ "$(cat "$r.pids" 2>/dev/null | wc -l)" -ge 2 ] && break; sleep 0.1; done
  kill -s "$sig" -- "-$runner"; wait "$runner"; rc=$?
  [ "$rc" -ne 0 ] && ok "runner: SIG$sig to the group exits non-zero" || bad "runner: SIG$sig exit" "$rc"
  check "runner: SIG$sig starts no queued suite" 2 "$(wc -l < "$r.started" | tr -d ' ')"
  check "runner: SIG$sig leaves no suite running" 0 "$(alive "$r.pids")"
done
r="$(newrepo)"; put "$r" deaf/run-deaf-tests.sh "trap '' TERM; sleep 20 & echo \$! >> '$r.pids'; wait \$!; echo 'passed: 1  failed: 0'"
CLAUDE_CHECKS_TIMEOUT=5 python3 "$r/tests/ci/run-all.py" > "$tmp/out" 2>&1; check "runner: a suite that ignores TERM: the run fails" 1 "$?"
check "runner: and it is killed" 0 "$(alive "$r.pids")"
r="$(newrepo)"; slow "$r" slowone 8
CHECK_SUITES_TIMEOUT=2 python3 "$r/tests/ci/run-all.py" > "$tmp/out" 2>&1; check "runner: CHECK_SUITES_TIMEOUT sets the limit" 1 "$?"
has "runner: and the message says how to change it" "CHECK_SUITES_TIMEOUT"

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
