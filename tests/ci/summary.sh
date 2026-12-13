#!/usr/bin/env bash
# Gate for the CI summary job: reads the workflow's `needs` context as JSON from
# the NEEDS_JSON environment variable and exits 0 only when there is at least
# one job and every job's result is exactly "success". A failed, cancelled or
# skipped job, an empty object, malformed JSON or a missing variable exits 1.
# Prints each job's result (and appends them to GITHUB_STEP_SUMMARY when set).
# Needs jq.
# Usage: NEEDS_JSON='{"suite":{"result":"success"}}' summary.sh
set -uo pipefail

if [ -z "${NEEDS_JSON:-}" ]; then
  echo "summary: NEEDS_JSON is empty or not set" >&2; exit 1
fi
# One "job<TAB>result" line per job; jq fails on malformed JSON or a non-object value.
if ! lines="$(printf '%s' "$NEEDS_JSON" | jq -er '
      if type == "object" and length > 0 then
        to_entries[] | "\(.key)\t\(.value.result // "missing" | tostring)"
      else error("needs must be a non-empty object") end' 2>&1)"; then
  echo "summary: cannot read NEEDS_JSON: $lines" >&2; exit 1
fi

status=0
{ [ -z "${GITHUB_STEP_SUMMARY:-}" ] || printf '### CI summary\n\n| Job | Result |\n|---|---|\n'; } >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
while IFS="$(printf '\t')" read -r job result; do
  echo "$job: $result"
  [ -z "${GITHUB_STEP_SUMMARY:-}" ] || printf '| %s | %s |\n' "$job" "$result" >> "$GITHUB_STEP_SUMMARY"
  [ "$result" = "success" ] || status=1
done <<<"$lines"
if [ "$status" -ne 0 ]; then echo "summary: not every job succeeded" >&2; else echo "summary: all jobs succeeded"; fi
exit "$status"
