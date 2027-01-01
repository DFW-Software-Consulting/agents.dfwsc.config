#!/usr/bin/env bash
# Print the test suites of this repository as a JSON array, found by file name:
#   shell   every run-*tests.sh (includes run-tests.sh), anywhere
#   node    every directory holding *.test.mjs (one suite per directory)
#   python  every tests/*_test.py
# Each entry is {"name": ..., "kind": ..., "path": ...}. Exits non-zero when no
# suite is found, when two suites share a name, or when a name or path holds a
# character outside [A-Za-z0-9._/-] (the output feeds a CI matrix).
# Not listed on purpose: the two plannotator SKILL.test.ts files (they need bun).
# Usage: list-suites.sh [repo root]   (default: the repository holding this script)
set -euo pipefail
root="${1:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
cd "$root"

# Listed first, so a git that fails partway fails here instead of yielding a short list.
files="$(git ls-files -co --exclude-standard | LC_ALL=C sort)" \
  || { echo "list-suites: git could not list the files under $root" >&2; exit 1; }

entries=()
seen_dirs=" "
while IFS= read -r f; do
  [ -f "$f" ] || continue   # a tracked file deleted from the work tree
  base="${f##*/}"; dir="${f%/*}"; [ "$dir" = "$f" ] && dir="."
  case "$base" in
    run-*tests.sh)
      n="${base%.sh}"; n="${n#run-}"; n="${n%-tests}"
      [ "$n" = "tests" ] && n="run-tests"
      entries+=("$n|shell|$f") ;;
    *.test.mjs)
      case "$seen_dirs" in *" $dir "*) continue ;; esac
      seen_dirs="$seen_dirs$dir "
      p="${dir%/}"; p="${p%/tests}"; p="${p%/test}"; p="${p##*/}"
      [ "$p" = "." ] || [ -z "$p" ] && p="root"
      entries+=("$p-node|node|$dir") ;;
    *_test.py)
      [ "$dir" = "tests" ] || continue
      entries+=("${base%_test.py}-py|python|$f") ;;
  esac
done <<<"$files"

if [ "${#entries[@]}" -eq 0 ]; then
  echo "list-suites: no test suites found under $root" >&2; exit 1
fi

dups="$(printf '%s\n' "${entries[@]}" | cut -d'|' -f1 | LC_ALL=C sort | uniq -d)"
if [ -n "$dups" ]; then
  echo "list-suites: duplicate suite names: $(printf '%s' "$dups" | tr '\n' ' ')" >&2; exit 1
fi

out=""
for e in "${entries[@]}"; do
  IFS='|' read -r n k p <<<"$e"
  case "$n$p" in
    *[!A-Za-z0-9._/-]*) echo "list-suites: unsupported character in '$n' or '$p'" >&2; exit 1 ;;
  esac
  out="$out${out:+,}{\"name\":\"$n\",\"kind\":\"$k\",\"path\":\"$p\"}"
done
printf '[%s]\n' "$out"
