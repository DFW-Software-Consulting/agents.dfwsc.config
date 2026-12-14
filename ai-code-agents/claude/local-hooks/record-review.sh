#!/usr/bin/env bash
# Record a code review of the current commit in the worktree's git dir, or check
# whether the commit has a valid one. The review itself is done by a separate
# reviewer (the pr-review skill in local mode); this only records its report. Run
# on request, never from a hook. Logic lives in _record_review.py; the record
# format and the validity rule in _review_stamp.py. checks-gate.sh reads the
# record when REVIEW_MODE is on.
#
# Usage: record-review.sh --dir <path> --report <file> --reviewer <text>
#        record-review.sh --check [--dir <path>]
# Stdout: one JSON object. Exit: 0 recorded passing / valid, 1 recorded not
#         passing / not valid, 2 error (nothing written), 3 tracked or untracked
#         files dirty (nothing written).
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
here="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
exec python3 "$here/_record_review.py" "$@"
