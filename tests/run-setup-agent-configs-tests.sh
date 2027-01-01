#!/usr/bin/env bash
# Exercise the real installer in a miniature checkout and throwaway HOME.
set -uo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo with spaces"; mkdir -p "$repo/ai-code-agents/claude"
cp "$root/setup-agent-configs.sh" "$repo/"
for kind in agents commands skills local-hooks hooks; do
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
printf 'ln() { return 1; }\n' > "$shim/bash-env"
run_with_failed_ln() { out="$(PATH="$shim:$PATH" BASH_ENV="$shim/bash-env" bash "$repo/setup-agent-configs.sh" claude-personal 2>&1)"; rc=$?; }
run_with_failed_ln
[ "$rc" -ne 0 ] && [ ! -L "$target" ] && [ -L "$target/example.md" ] && ok "failed link creation restores the original directory" || bad "rollback"

fresh
run
[ "$rc" -eq 0 ] && [ "$target" -ef "$source" ] && ok "empty legacy directory migrates" || bad "empty directory"

# --- omp target ---------------------------------------------------------
mkdir -p "$repo/ai-code-agents/omp"
printf 'rules\n' > "$repo/ai-code-agents/omp/AGENTS.md"
printf 'hard rules\n' > "$repo/ai-code-agents/omp/RULES.md"
printf 'append\n' > "$repo/ai-code-agents/omp/APPEND_SYSTEM.md"
printf 'skills:\n  enableAgentsUser: false\ndisabledProviders:\n  - openrouter\n  - huggingface\nmodels:\n  noJudge: true\n' > "$repo/ai-code-agents/omp/config.yml"
printf '{"mcpServers":{}}\n' > "$repo/ai-code-agents/omp/mcp.json"
mkdir -p "$repo/ai-code-agents/omp/skills"
ln -s "../../claude/skills/example" "$repo/ai-code-agents/omp/skills/example"
omp_home() { rm -rf "$HOME"; mkdir -p "$HOME"; }
# Always run with a stub omp on PATH so no test reaches a real omp.
stub="$tmp/stubbin"; mkdir -p "$stub"
cat > "$stub/omp" <<'STUB'
#!/bin/sh
echo "$*" >> "$OMP_LOG"
if [ "$1 $2" = "config get" ]; then
  case "$3" in
    disabledProviders)
      [ "${OMP_STUB_PROVIDERS_FAIL:-}" = 1 ] && exit 1
      [ "${OMP_STUB_PROVIDERS_EMPTY:-}" = 1 ] && exit 0
      echo "${OMP_STUB_PROVIDERS:-[]}" ;;
    models.noJudge) echo "${OMP_STUB_NOJUDGE:-false}" ;;
    *) echo "${OMP_STUB_VALUE:-true}" ;;
  esac
fi
exit 0
STUB
chmod +x "$stub/omp"; export OMP_LOG="$tmp/omp.log"
run_omp() { out="$(PATH="${TEST_PATH:-$stub:$PATH}" bash "$repo/setup-agent-configs.sh" omp 2>&1)"; rc=$?; }
oa="$HOME/.omp/agent"; osrc="$repo/ai-code-agents"
omp_home
mkdir -p "$oa"
ln -s "$osrc/claude/hooks" "$oa/hooks"
ln -s "$osrc/claude/local-hooks" "$oa/local-hooks"
run_omp
[ "$rc" -eq 0 ] && [ ! -e "$oa/hooks" ] && [ ! -e "$oa/local-hooks" ] \
  && ok "stale DFW hook links are removed" || bad "stale DFW hook links"

omp_home
mkdir -p "$oa/hooks" "$oa/local-hooks"
run_omp
[ "$rc" -eq 0 ] && [ -d "$oa/hooks" ] && [ -d "$oa/local-hooks" ] \
  && ok "real hook directories are preserved" || bad "real hook directories"

omp_home
run_omp
[ "$rc" -eq 0 ] && [ -L "$oa/AGENTS.md" ] && [ "$oa/AGENTS.md" -ef "$osrc/omp/AGENTS.md" ] \
  && [ -f "$oa/mcp.json" ] && [ ! -L "$oa/mcp.json" ] && cmp -s "$oa/mcp.json" "$osrc/omp/mcp.json" \
  && [ -L "$oa/RULES.md" ] && [ "$oa/RULES.md" -ef "$osrc/omp/RULES.md" ] \
  && [ -L "$oa/APPEND_SYSTEM.md" ] && [ "$oa/APPEND_SYSTEM.md" -ef "$osrc/omp/APPEND_SYSTEM.md" ] \
  && ok "omp links rules and seeds mcp.json as a copy" || bad "omp rules/mcp"
[ -L "$oa/skills" ] && [ "$oa/skills" -ef "$osrc/omp/skills" ] \
  && [ -L "$oa/commands" ] && [ "$oa/commands" -ef "$osrc/claude/commands" ] \
  && [ -L "$oa/dfwsc-hooks" ] && [ "$oa/dfwsc-hooks" -ef "$osrc/claude" ] \
  && [ ! -e "$oa/hooks" ] && [ ! -e "$oa/local-hooks" ] \
  && ok "omp links filtered skills, commands and isolated hook assets" || bad "omp shared assets links"
[ -f "$oa/config.yml" ] && [ ! -L "$oa/config.yml" ] && cmp -s "$oa/config.yml" "$osrc/omp/config.yml" \
  && ok "omp config.yml is a seeded copy, not a link" || bad "omp config.yml seed"
[ ! -e "$oa/agents" ] && [ ! -L "$oa/agents" ] && [ ! -L "$oa/extensions" ] \
  && ok "missing omp agents/extensions sources are skipped, no dangling link" || bad "omp missing dirs"

mkdir -p "$osrc/omp/agents" "$osrc/omp/extensions"
printf 'x\n' > "$osrc/omp/agents/a.md"; printf 'x\n' > "$osrc/omp/extensions/e.ts"
printf 'omp-changed\n' >> "$oa/config.yml"; printf 'omp-mcp-changed\n' >> "$oa/mcp.json"
run_omp
[ "$rc" -eq 0 ] && [ "$oa/agents" -ef "$osrc/omp/agents" ] && [ "$oa/extensions" -ef "$osrc/omp/extensions" ] \
  && ok "omp links agents and extensions once their sources exist" || bad "omp agents/extensions link"
grep -q omp-changed "$oa/config.yml" && grep -q omp-mcp-changed "$oa/mcp.json" \
  && ok "rerun never overwrites omp's own config.yml or mcp.json" || bad "omp config overwritten"
printf '%s' "$out" | grep -q "OpenCode watches" && bad "omp target prints the OpenCode reload line" || ok "omp target does not print the OpenCode reload line"

omp_home; mkdir -p "$oa"
printf 'my own rules\n' > "$oa/AGENTS.md"
run_omp
[ "$rc" -ne 0 ] && [ ! -L "$oa/AGENTS.md" ] && [ "$(cat "$oa/AGENTS.md")" = "my own rules" ] \
  && printf '%s' "$out" | grep -q "Refusing to replace customized file: $oa/AGENTS.md" \
  && ok "omp refuses a customized AGENTS.md and leaves it untouched" || bad "omp customized AGENTS.md"

omp_home; mkdir -p "$oa"; printf 'my append\n' > "$oa/APPEND_SYSTEM.md"
run_omp
[ "$rc" -ne 0 ] && [ ! -L "$oa/APPEND_SYSTEM.md" ] && [ "$(cat "$oa/APPEND_SYSTEM.md")" = "my append" ] \
  && printf '%s' "$out" | grep -q "Refusing to replace customized file: $oa/APPEND_SYSTEM.md" \
  && ok "omp refuses a customized APPEND_SYSTEM.md and leaves it untouched" || bad "omp customized APPEND_SYSTEM.md"

omp_home; mkdir -p "$oa/skills"; printf 'mine\n' > "$oa/skills/own.md"
run_omp
[ "$rc" -ne 0 ] && [ ! -L "$oa/skills" ] && [ "$(cat "$oa/skills/own.md")" = mine ] \
  && printf '%s' "$out" | grep -q "Refusing to replace existing non-symlink path: $oa/skills" \
  && ok "omp refuses a real skills directory" || bad "omp real skills dir"

# a refused folder must not leave the gate and bridge unlinked
for refused in skills commands agents; do
  omp_home; mkdir -p "$oa/$refused"; printf 'mine\n' > "$oa/$refused/own.md"
  run_omp
  [ "$rc" -ne 0 ] && [ -L "$oa/extensions" ] && [ "$oa/extensions" -ef "$osrc/omp/extensions" ] \
    && [ ! -L "$oa/$refused" ] && [ "$(cat "$oa/$refused/own.md")" = mine ] \
    && printf '%s' "$out" | grep -q "Refusing to replace existing non-symlink path: $oa/$refused" \
    && ok "omp refuses a real $refused directory but still links extensions" || bad "omp extensions after refused $refused"
done

# existing omp config.yml: set only skills.enableAgentsUser, through omp itself
existing_cfg() { omp_home; mkdir -p "$oa"; printf 'theme:\n  dark: titanium\n' > "$oa/config.yml"; cp "$oa/config.yml" "$tmp/cfg.orig"; : > "$OMP_LOG"; }

existing_cfg
OMP_STUB_VALUE=true run_omp
grep -qx "config set skills.enableAgentsUser false" "$OMP_LOG" && cmp -s "$oa/config.yml" "$tmp/cfg.orig" && [ "$rc" -eq 0 ] \
  && ok "existing config without the setting: omp config set is called, file untouched by setup" || bad "omp existing config set"

existing_cfg
OMP_STUB_VALUE=false OMP_STUB_NOJUDGE=true OMP_STUB_PROVIDERS='["huggingface","openrouter"]' run_omp
! grep -q "config set" "$OMP_LOG" && grep -q "config get skills.enableAgentsUser" "$OMP_LOG" && cmp -s "$oa/config.yml" "$tmp/cfg.orig" && [ "$rc" -eq 0 ] \
  && ok "setting already false: no set call" || bad "omp already false"

existing_cfg
TEST_PATH="$tmp/nobin:/usr/bin:/bin" run_omp
[ "$rc" -eq 0 ] && printf '%s' "$out" | grep -q "omp config set skills.enableAgentsUser false" && cmp -s "$oa/config.yml" "$tmp/cfg.orig" && [ ! -s "$OMP_LOG" ] \
  && ok "no omp on PATH: command printed, file untouched, exit 0" || bad "omp missing from PATH"

existing_cfg
cat > "$tmp/failstub.sh" <<'STUB'
#!/bin/sh
echo "$*" >> "$OMP_LOG"
[ "$1 $2" = "config get" ] && echo true
[ "$1 $2" = "config set" ] && exit 1
exit 0
STUB
mkdir -p "$tmp/failbin"; cp "$tmp/failstub.sh" "$tmp/failbin/omp"; chmod +x "$tmp/failbin/omp"
TEST_PATH="$tmp/failbin:$PATH" run_omp
[ "$rc" -eq 0 ] && grep -qx "config set skills.enableAgentsUser false" "$OMP_LOG" \
  && printf '%s' "$out" | grep -q "omp config set skills.enableAgentsUser false" && ! printf '%s' "$out" | grep -q "through omp" \
  && cmp -s "$oa/config.yml" "$tmp/cfg.orig" \
  && ok "failing omp config set: command printed, file untouched, exit 0" || bad "omp set failure fallback"

bash "$repo/setup-agent-configs.sh" help 2>&1 | grep -q omp && ok "usage lists omp" || bad "omp usage"


# metered providers: seed carries the settings; an existing config gets them through omp
seed="$root/ai-code-agents/omp/config.yml"
grep -q 'openrouter' "$seed" && grep -q 'huggingface' "$seed" && grep -q 'noJudge: true' "$seed" && grep -q 'enableAgentsUser: false' "$seed" \
  && ok "seed lists the disabled providers and noJudge" || bad "omp seed settings"

existing_cfg
run_omp
grep -qxF 'config set disabledProviders ["openrouter","huggingface"]' "$OMP_LOG" && grep -qx "config set models.noJudge true" "$OMP_LOG" \
  && [ "$rc" -eq 0 ] && cmp -s "$oa/config.yml" "$tmp/cfg.orig" \
  && ok "existing config with empty provider list: both providers and noJudge set through omp" || bad "omp empty provider list"

existing_cfg
OMP_STUB_PROVIDERS='["mycorp"]' run_omp
grep -qxF 'config set disabledProviders ["mycorp","openrouter","huggingface"]' "$OMP_LOG" && [ "$rc" -eq 0 ] \
  && ok "existing provider entry is kept and the missing ids are appended" || bad "omp provider merge"

existing_cfg
OMP_STUB_PROVIDERS='["huggingface","mycorp"]' run_omp
grep -qxF 'config set disabledProviders ["huggingface","mycorp","openrouter"]' "$OMP_LOG" \
  && ok "only the missing provider id is added" || bad "omp partial provider merge"

existing_cfg
OMP_STUB_PROVIDERS='not json at all' run_omp
! grep -q "config set disabledProviders" "$OMP_LOG" && [ "$rc" -eq 0 ] \
  && printf '%s' "$out" | grep -qF "omp config set disabledProviders" \
  && ok "unparsable provider value: nothing written, command printed" || bad "omp unparsable providers"

existing_cfg
OMP_STUB_VALUE=false OMP_STUB_NOJUDGE=true OMP_STUB_PROVIDERS='["openrouter","huggingface","mycorp"]' run_omp
! grep -q "config set" "$OMP_LOG" && [ "$rc" -eq 0 ] \
  && ok "settings already in place: repeat run changes nothing" || bad "omp provider repeat"

existing_cfg
TEST_PATH="$tmp/nobin:/usr/bin:/bin" run_omp
printf '%s' "$out" | grep -qF 'omp config set disabledProviders ["openrouter","huggingface"]' && printf '%s' "$out" | grep -qF "omp config set models.noJudge true" \
  && [ ! -s "$OMP_LOG" ] && ok "no omp on PATH: provider and noJudge commands printed" || bad "omp missing: provider commands"

existing_cfg
OMP_STUB_PROVIDERS_FAIL=1 run_omp
! grep -q "config set disabledProviders" "$OMP_LOG" && [ "$rc" -eq 0 ] \
  && printf '%s' "$out" | grep -q "Could not read the current disabledProviders" \
  && ok "failed provider read: nothing written, command printed" || bad "omp failed provider read"

existing_cfg
OMP_STUB_PROVIDERS_EMPTY=1 run_omp
! grep -q "config set disabledProviders" "$OMP_LOG" && [ "$rc" -eq 0 ] \
  && printf '%s' "$out" | grep -q "Could not read the current disabledProviders" \
  && ok "empty provider read: treated as unreadable, nothing written" || bad "omp empty provider read"

# omp-only commands: ~/.agents is shared with other tools, so only our own link is ever replaced
mkdir -p "$osrc/omp/commands"; printf 'ship\n' > "$osrc/omp/commands/ship.md"
cmds="$HOME/.agents/commands"

omp_home
run_omp
[ "$rc" -eq 0 ] && [ -L "$cmds" ] && [ "$cmds" -ef "$osrc/omp/commands" ] \
  && ok "omp links its own commands into ~/.agents/commands" || bad "omp agents commands link"
run_omp
[ "$rc" -eq 0 ] && [ "$cmds" -ef "$osrc/omp/commands" ] && [ "$(find "$HOME/.agents" -mindepth 1 | wc -l)" -eq 1 ] \
  && ok "rerun leaves the omp commands link alone" || bad "omp agents commands rerun"

omp_home; mkdir -p "$cmds"; printf 'mine\n' > "$cmds/own.md"
run_omp
[ "$rc" -ne 0 ] && [ ! -L "$cmds" ] && [ "$(cat "$cmds/own.md")" = mine ] \
  && [ "$oa/extensions" -ef "$osrc/omp/extensions" ] && [ "$oa/dfwsc-hooks" -ef "$osrc/claude" ] \
  && printf '%s' "$out" | grep -q "Refusing to replace existing non-symlink path: $cmds" \
  && ok "omp preserves a foreign ~/.agents/commands folder and links the rest" || bad "omp foreign commands folder"

omp_home; mkdir -p "$HOME/.agents" "$HOME/elsewhere"
ln -s "$HOME/elsewhere" "$cmds"
run_omp
[ "$rc" -ne 0 ] && [ "$(readlink "$cmds")" = "$HOME/elsewhere" ] \
  && printf '%s' "$out" | grep -q "Refusing to replace existing link: $cmds" \
  && ok "omp preserves a foreign ~/.agents/commands link" || bad "omp foreign commands link"

omp_home; mkdir -p "$HOME/.agents"
ln -s "$tmp/old checkout/ai-code-agents/omp/commands" "$cmds"
run_omp
[ "$rc" -eq 0 ] && [ "$cmds" -ef "$osrc/omp/commands" ] \
  && ok "omp repoints a commands link from another checkout" || bad "omp commands repoint"

# private rules for every omp session: linked only when this machine has them; a foreign file stays
priv="$HOME/.claude/omp/private-all.md"; rule="$oa/rules/jc-private.md"

omp_home
run_omp
[ "$rc" -eq 0 ] && [ ! -e "$rule" ] && [ ! -L "$rule" ] \
  && ok "omp without private rules makes no rule link and succeeds" || bad "omp no private rules"

omp_home; mkdir -p "${priv%/*}"; printf 'private\n' > "$priv"
run_omp
[ "$rc" -eq 0 ] && [ -L "$rule" ] && [ "$(readlink "$rule")" = "$priv" ] \
  && ok "omp links the private rules as rules/jc-private.md" || bad "omp private link"
run_omp
[ "$rc" -eq 0 ] && [ "$(readlink "$rule")" = "$priv" ] && [ "$(find "$oa/rules" -mindepth 1 | wc -l)" -eq 1 ] \
  && ok "rerun leaves the private rules link alone" || bad "omp private rerun"

omp_home; mkdir -p "${priv%/*}" "$oa/rules"; printf 'private\n' > "$priv"; printf 'mine\n' > "$rule"
run_omp
[ "$rc" -eq 0 ] && [ ! -L "$rule" ] && [ "$(cat "$rule")" = mine ] && printf '%s' "$out" | grep -qF "Left existing $rule" \
  && [ "$cmds" -ef "$osrc/omp/commands" ] \
  && ok "omp keeps a foreign jc-private.md and finishes setup" || bad "omp foreign private file"

omp_home; mkdir -p "${priv%/*}" "$oa/rules"; printf 'private\n' > "$priv"; ln -s "$HOME/elsewhere.md" "$rule"
run_omp
[ "$rc" -eq 0 ] && [ "$(readlink "$rule")" = "$HOME/elsewhere.md" ] && printf '%s' "$out" | grep -qF "Left existing $rule" \
  && ok "omp keeps a foreign jc-private.md link" || bad "omp foreign private link"

omp_home; mkdir -p "${priv%/*}" "$oa"; printf 'private\n' > "$priv"; printf 'mine\n' > "$oa/rules"
run_omp
[ "$rc" -eq 0 ] && [ "$(cat "$oa/rules")" = mine ] && [ "$cmds" -ef "$osrc/omp/commands" ] \
  && ok "omp leaves a rules path that is not a folder and finishes setup" || bad "omp rules not a folder"

echo; echo "passed: $pass  failed: $fail"
[ "$fail" -eq 0 ]
