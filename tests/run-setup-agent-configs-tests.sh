#!/usr/bin/env bash
# Exercise the real installer in a miniature checkout and throwaway HOME.
set -uo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo with spaces"; mkdir -p "$repo/ai-code-agents/claude"
cp "$root/setup-agent-configs.sh" "$repo/"
for kind in agents commands skills; do
  mkdir -p "$repo/ai-code-agents/claude/$kind"
  printf 'test\n' > "$repo/ai-code-agents/claude/$kind/example.md"
done
export HOME="$tmp/home"
pass=0; fail=0
ok() { pass=$((pass+1)); echo "ok   - $1"; }
bad() { fail=$((fail+1)); echo "FAIL - $1"; }
fresh() { rm -rf "$HOME"; mkdir -p "$HOME/.claude-personal/agents"; }
run() { out="$(bash "$repo/setup-agent-configs.sh" claude-personal 2>&1)"; rc=$?; }
target="$HOME/.claude-personal/agents"; source="$repo/ai-code-agents/claude/agents"

fresh
ln -s "$source/example.md" "$target/example.md"
ln -s "$source/removed.md" "$target/removed.md"
ln -s "$source/.old.md" "$target/.old.md"
run
[ "$rc" -eq 0 ] && [ -L "$target" ] && [ "$target" -ef "$source" ] && ok "legacy links migrate" || bad "legacy migration"
backup="$(find "$HOME/.claude-personal" -maxdepth 1 -type d -name 'agents.legacy.*' | head -1)"
[ -n "$backup" ] && [ -L "$backup/links/example.md" ] && [ -L "$backup/links/removed.md" ] && ok "original links retained for recovery" || bad "migration backup"
run
[ "$rc" -eq 0 ] && [ "$(find "$HOME/.claude-personal" -maxdepth 1 -name 'agents.legacy.*' | wc -l)" -eq 1 ] \
  && ok "second run is a no-op" || bad "repeat run"

fresh
ln -s "$repo/ai-code-agents/claude/skills/example.md" "$target/example.md"
run
[ "$rc" -ne 0 ] && [ ! -L "$target" ] && [ -L "$target/example.md" ] && ok "wrong source tree is refused intact" || bad "wrong source"

fresh
ln -s "$repo/../outside.md" "$target/example.md"
run
[ "$rc" -ne 0 ] && [ ! -L "$target" ] && [ -L "$target/example.md" ] && ok "escaping target is refused intact" || bad "escaping target"

fresh
printf 'keep\n' > "$target/personal.md"
run
[ "$rc" -ne 0 ] && [ "$(cat "$target/personal.md")" = keep ] && ok "real files are preserved" || bad "real file"

fresh
ln -s "$source/example.md" "$target/renamed.md"
run
[ "$rc" -ne 0 ] && [ -L "$target/renamed.md" ] && ok "renamed mapping is refused" || bad "renamed mapping"

fresh
# Correct relative links are resolved against their containing directory.
ln -s "../../../repo with spaces/ai-code-agents/claude/agents/example.md" "$target/example.md"
run
[ "$rc" -eq 0 ] && [ "$target" -ef "$source" ] && ok "relative link migration works" || bad "relative target"

fresh
ln -s "$source/example.md" "$target/example.md"
shim="$tmp/bin"; mkdir -p "$shim"
printf '#!/bin/sh\nexit 1\n' > "$shim/ln"; chmod +x "$shim/ln"
PATH="$shim:$PATH" run
[ "$rc" -ne 0 ] && [ ! -L "$target" ] && [ -L "$target/example.md" ] && ok "failed link creation restores the original directory" || bad "rollback"

fresh
run
[ "$rc" -eq 0 ] && [ "$target" -ef "$source" ] && ok "empty legacy directory migrates" || bad "empty directory"

echo; echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
