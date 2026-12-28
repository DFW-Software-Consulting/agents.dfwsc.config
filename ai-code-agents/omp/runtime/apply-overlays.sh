#!/usr/bin/env bash
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
VERSION=19.8.14

apply_set() {
  local package="$1" dir="$ROOT/packages/$1" patch_dir="$ROOT/patches/$1"
  [[ -d "$dir" ]] || { echo "omp source runtime: missing $package source; run bootstrap.sh" >&2; exit 1; }
  [[ "$(node -p "require('$dir/package.json').version")" == "$VERSION" ]] || {
    echo "omp source runtime: $package must be exactly $VERSION" >&2; exit 1;
  }
  [[ -d "$patch_dir" ]] || return 0
  while IFS= read -r -d '' patch; do
    if (cd "$dir" && GIT_DIR=/dev/null git apply --no-index --check "$patch" >/dev/null 2>&1); then
      (cd "$dir" && GIT_DIR=/dev/null git apply --no-index --whitespace=nowarn "$patch")
    elif (cd "$dir" && GIT_DIR=/dev/null git apply --no-index --reverse --check "$patch" >/dev/null 2>&1); then
      : # Already applied; this makes a complete overlay rerun idempotent.
    else
      echo "omp source runtime: overlay does not apply cleanly: $patch" >&2
      exit 1
    fi
  done < <(find "$patch_dir" -type f -name '*.patch' -print0 | sort -z)
}

apply_set coding-agent
apply_set pi-ai
