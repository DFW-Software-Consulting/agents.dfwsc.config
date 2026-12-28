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
BUN="$ROOT/node_modules/.bin/bun"
if [[ ! -x "$BUN" ]]; then
  BUN="$(command -v bun || true)"
fi
[[ -n "$BUN" && -x "$BUN" ]] || { echo "omp source runtime: Bun >=1.4.4 is required (install the pinned bun dependency)" >&2; exit 127; }
BUN_VERSION=$("$BUN" --version)
if [[ "$(printf '%s\n' "$BUN_VERSION" 1.4.4 | sort -V | head -1)" != "1.4.4" ]]; then
  echo "omp source runtime: Bun >=1.4.4 is required (found $BUN_VERSION)" >&2
  exit 127
fi
echo "omp source runtime ready: $ROOT (source entry $PACKAGES/coding-agent/src/cli.ts)"
