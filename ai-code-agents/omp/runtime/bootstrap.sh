#!/usr/bin/env bash
set -euo pipefail

ROOT=$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
VERSION=19.8.14
PACKAGES="$ROOT/packages"
TMP="$ROOT/.tmp/bootstrap.$$"
mkdir -p "$PACKAGES" "$TMP"
trap 'rm -rf "$TMP"' EXIT

command -v npm >/dev/null 2>&1 || { echo "omp source runtime: npm is required" >&2; exit 127; }

stage() {
  local name="$1" dir="$PACKAGES/$2" archive
  rm -rf "$dir"
  mkdir -p "$dir"
  archive=$(npm pack "@oh-my-pi/$name@$VERSION" --pack-destination "$TMP" --silent)
  archive="$TMP/$(basename "$archive")"
  tar -xzf "$archive" -C "$dir" --strip-components=1
  [[ -f "$dir/package.json" ]] || { echo "omp source runtime: $name archive has no package.json" >&2; exit 1; }
  [[ "$(node -p "require('$dir/package.json').version")" == "$VERSION" ]] || {
    echo "omp source runtime: staged $name is not $VERSION" >&2; exit 1;
  }
  [[ ! -L "$dir" && -w "$dir" ]] || { echo "omp source runtime: staged $name is not a writable real directory" >&2; exit 1; }
}

stage pi-coding-agent coding-agent
stage pi-ai pi-ai

# Install all transitive dependencies from the lockfile, without lifecycle scripts.
# npm's file dependencies are replaced by symlinks to the staged source trees below;
# this keeps the source copies independent from npm's cache and patchable in place.
export npm_config_userconfig=/dev/null
export npm_config_global=false
npm install --ignore-scripts --no-audit --no-fund "$@"

mkdir -p "$ROOT/node_modules/@oh-my-pi"
rm -rf "$ROOT/node_modules/@oh-my-pi/pi-coding-agent" "$ROOT/node_modules/@oh-my-pi/pi-ai"
ln -s ../../packages/coding-agent "$ROOT/node_modules/@oh-my-pi/pi-coding-agent"
ln -s ../../packages/pi-ai "$ROOT/node_modules/@oh-my-pi/pi-ai"

"$ROOT/apply-overlays.sh"
# Pick the first Bun that runs and is >=1.4.4. Order: platform package (the real binary
# under `npm install --ignore-scripts`), node_modules/.bin/bun (a placeholder that exits 1
# until its postinstall runs), then PATH. Keep in sync with the copy in omp-src.
BUN=""
BUN_FOUND=()
for candidate in "$ROOT"/node_modules/@oven/bun-*/bin/bun "$ROOT/node_modules/.bin/bun" "$(command -v bun || true)"; do
  [[ -n "$candidate" && -x "$candidate" ]] || continue
  if ! candidate_version=$("$candidate" --version 2>/dev/null | head -n 1) || [[ -z "$candidate_version" ]]; then
    BUN_FOUND+=("unusable $candidate (--version failed)")
  elif [[ "$(printf '%s\n' "$candidate_version" 1.4.4 | sort -V | head -1)" != "1.4.4" ]]; then
    BUN_FOUND+=("found $candidate_version at $candidate")
  else
    BUN="$candidate"
    break
  fi
done
if [[ -z "$BUN" ]]; then
  echo "omp source runtime: Bun >=1.4.4 is required ($(IFS=';'; echo "${BUN_FOUND[*]:-no bun found}"))" >&2
  exit 127
fi
echo "omp source runtime ready: $ROOT (source entry $PACKAGES/coding-agent/src/cli.ts)"
