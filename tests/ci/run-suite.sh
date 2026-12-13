#!/usr/bin/env bash
# Run one test suite the way CI does, and the same way on a developer machine.
#   run-suite.sh <shell|node|python> <path>
#     shell   path is a run-*tests.sh file          (bash <path>)
#     node    path is a directory of *.test.mjs     (node --test, TAP reporter)
#     python  path is a *_test.py file              (python3 -m unittest -v)
# The suite runs from the repository root with an empty temporary HOME, its own
# TMPDIR and PUBLIC_TEXT_GATE_NO_NETWORK=1. Output is streamed. The exit code is
# the suite's own, except that exit 1 is forced when a suite that exited 0 ran zero
# tests, passed no test (node or python, all skipped), or (shell) printed a
# non-zero failed count.
# When GITHUB_STEP_SUMMARY is set, the suite name, result, pass/fail/skip counts
# and each distinct skip reason with its count are appended to it. The name is
# $SUITE_NAME, or else derived from the path.
set -uo pipefail

kind="${1:-}"; path="${2:-}"
if [ "$#" -ne 2 ] || [ -z "$path" ]; then
  echo "usage: run-suite.sh <shell|node|python> <path>" >&2; exit 2
fi
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root" || exit 2
case "$kind" in
  shell|python) [ -f "$path" ] || { echo "run-suite: no such file: $path" >&2; exit 2; } ;;
  node) [ -d "$path" ] || { echo "run-suite: no such directory: $path" >&2; exit 2; } ;;
  *) echo "run-suite: unknown kind '$kind'" >&2; exit 2 ;;
esac
name="${SUITE_NAME:-$path}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/home" "$work/tmp"
log="$work/output.log"

export HOME="$work/home" TMPDIR="$work/tmp" PUBLIC_TEXT_GATE_NO_NETWORK=1
echo "run-suite: $name ($kind $path)"

# The pipe keeps output streaming; pipefail makes tee's success not hide the suite's code.
case "$kind" in
  shell)  bash "$path" 2>&1 | tee "$log" ;;
  node)   node --test --test-reporter=tap "$path"/*.test.mjs 2>&1 | tee "$log" ;;
  python) python3 -m unittest -v "$path" 2>&1 | tee "$log" ;;
esac
rc="${PIPESTATUS[0]}"

# Counts. Empty means "not reported".
passed=""; failed=""; skipped=""; total=""
reasons="$work/reasons.txt"; : > "$reasons"
case "$kind" in
  shell)
    # Suites end with "passed: N  failed: M" or "N passed, M failed"; fall back to counting lines.
    summary_line="$(grep -E '(passed:? *[0-9]+|[0-9]+ passed)' "$log" | tail -n 1 || true)"
    passed="$(printf '%s' "$summary_line" | sed -nE 's/.*passed:? *([0-9]+).*/\1/p; s/.*[^0-9]([0-9]+) passed.*/\1/p; s/^([0-9]+) passed.*/\1/p' | head -n 1)"
    failed="$(printf '%s' "$summary_line" | sed -nE 's/.*failed:? *([0-9]+).*/\1/p; s/.*[^0-9]([0-9]+) failed.*/\1/p; s/^([0-9]+) failed.*/\1/p' | head -n 1)"
    [ -n "$passed" ] || passed="$(grep -c '^ok ' "$log" || true)"
    [ -n "$failed" ] || failed="$(grep -c '^FAIL' "$log" || true)"
    grep '^skip - ' "$log" | sed 's/^skip - //' > "$reasons" || true
    skipped="$(wc -l < "$reasons" | tr -d ' ')"
    ;;
  node)
    total="$(sed -nE 's/^# tests ([0-9]+)$/\1/p' "$log" | tail -n 1)"
    passed="$(sed -nE 's/^# pass ([0-9]+)$/\1/p' "$log" | tail -n 1)"
    failed="$(sed -nE 's/^# fail ([0-9]+)$/\1/p' "$log" | tail -n 1)"
    skipped="$(sed -nE 's/^# skipped ([0-9]+)$/\1/p' "$log" | tail -n 1)"
    grep -E '^[[:space:]]*(not )?ok [0-9]+ .* # SKIP' "$log" | sed -E 's/^.* # SKIP ?//' > "$reasons" || true
    # A file that registers no test still shows up as one passing top-level "test"
    # named after the file; it is not a real test, so it is taken out of the counts.
    empty_files="$(grep -cE '^ok [0-9]+ - .*\.test\.mjs$' "$log" || true)"
    total="$(( ${total:-0} - empty_files ))"; passed="$(( ${passed:-0} - empty_files ))"
    ;;
  python)
    total="$(sed -nE 's/^Ran ([0-9]+) tests? in .*/\1/p' "$log" | tail -n 1)"
    res="$(grep -E '^(OK|FAILED)' "$log" | tail -n 1 || true)"
    skipped="$(printf '%s' "$res" | sed -nE 's/.*skipped=([0-9]+).*/\1/p')"; skipped="${skipped:-0}"
    failed="$(( $(printf '%s' "$res" | sed -nE 's/.*failures=([0-9]+).*/\1/p' | grep . || echo 0) + $(printf '%s' "$res" | sed -nE 's/.*errors=([0-9]+).*/\1/p' | grep . || echo 0) ))"
    passed="$(( ${total:-0} - failed - skipped ))"
    grep -E ' \.\.\. skipped ' "$log" | sed -E "s/^.* \.\.\. skipped '?//; s/'$//" > "$reasons" || true
    ;;
esac
passed="${passed:-0}"; failed="${failed:-0}"; skipped="${skipped:-0}"

result=pass; code="$rc"
if { [ "$kind" = node ] || [ "$kind" = python ]; } && [ "${total:-0}" -eq 0 ]; then
  echo "run-suite: $name ran zero tests; failing" >&2
  result="fail (zero tests)"; [ "$code" -ne 0 ] || code=1
elif { [ "$kind" = node ] || [ "$kind" = python ]; } && [ "$passed" -eq 0 ] && [ "$rc" -eq 0 ]; then
  echo "run-suite: $name passed no test (all skipped); failing" >&2
  result="fail (all skipped)"; code=1
elif [ "$kind" = shell ] && [ "$rc" -eq 0 ] && [ "$failed" -gt 0 ]; then
  echo "run-suite: $name exited 0 but reported $failed failed; failing" >&2
  result="fail (reported failures)"; code=1
elif [ "$kind" = shell ] && [ "$rc" -eq 0 ] && [ "$passed" -eq 0 ]; then
  echo "run-suite: $name exited 0 but ran zero tests; failing" >&2
  result="fail (zero tests)"; code=1
elif [ "$rc" -ne 0 ]; then
  result=fail
fi

# One Markdown-safe line of text: no pipes, tags, backticks, control characters or newlines.
md_safe() {
  LC_ALL=C tr -d '\000-\010\013-\037\177' | tr '\t\r' '  ' | cut -c1-200 \
    | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e 's/|/\&#124;/g' -e 's/`/\&#96;/g' -e 's/\\/\&#92;/g'
}

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    printf '### %s\n\n' "$(printf '%s' "$name" | md_safe)"
    printf '| Result | Passed | Failed | Skipped |\n|---|---|---|---|\n'
    printf '| %s | %s | %s | %s |\n\n' "$result" "$passed" "$failed" "$skipped"
    if [ -s "$reasons" ]; then
      printf '| Skipped | Reason |\n|---|---|\n'
      sort "$reasons" | uniq -c | sort -rn | while read -r count reason; do
        printf '| %s | %s |\n' "$count" "$(printf '%s' "$reason" | md_safe)"
      done
      printf '\n'
    fi
  } >> "$GITHUB_STEP_SUMMARY"
fi

echo "run-suite: $name: $result (passed $passed, failed $failed, skipped $skipped, exit $code)"
exit "$code"
