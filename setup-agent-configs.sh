#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf 'Usage: %s [claude|claude-personal|opencode|omp|codex|gemini|hermes|all]\n' "${0##*/}"
}

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
target="${1:-all}"
hermes_skipped=0

dir_contains_only_source_links() {
  local dir="$1" source="$2"
  [ -d "$source" ] || return 1
  command -v python3 >/dev/null 2>&1 || return 1
  python3 - "$dir" "$source" <<'PY'
import os
import sys

directory, source = sys.argv[1:]
try:
    with os.scandir(directory) as entries:
        for entry in entries:
            expected = os.path.join(source, entry.name)
            if not entry.is_symlink() or os.path.realpath(entry.path) != os.path.realpath(expected):
                sys.exit(1)
except OSError:
    sys.exit(1)
PY
}

link_path() {
  local source="$1"
  local target_path="$2"

  if [ -e "$target_path" ] && [ "$source" -ef "$target_path" ]; then
    return
  fi

  if [ -e "$target_path" ] || [ -L "$target_path" ]; then
    if [ -L "$target_path" ]; then
      rm "$target_path"
    elif [ -d "$target_path" ] && dir_contains_only_source_links "$target_path" "$source"; then
      local backup
      backup="$(mktemp -d "${target_path}.legacy.XXXXXX")" || return 1
      if ! mv -- "$target_path" "$backup/links"; then
        rmdir -- "$backup"
        return 1
      fi
      if ln -s "$source" "$target_path"; then
        printf 'Migrated legacy links: %s (originals retained in %s/links)\n' "$target_path" "$backup"
        return 0
      fi
      printf 'Could not create replacement link; restoring %s\n' "$target_path" >&2
      if mv -- "$backup/links" "$target_path"; then
        rmdir -- "$backup"
      else
        printf 'Restore failed; original links remain in %s/links\n' "$backup" >&2
      fi
      return 1
    else
      printf 'Refusing to replace existing non-symlink path: %s\n' "$target_path" >&2
      printf 'Move it aside manually, then rerun setup if you want this repo linked there.\n' >&2
      return 1
    fi
  fi

  ln -s "$source" "$target_path"
}

link_managed_file() {
  local source="$1" target_path="$2"
  if [ -f "$target_path" ] && [ ! -L "$target_path" ]; then
    if ! cmp -s "$source" "$target_path"; then
      printf 'Refusing to replace customized file: %s (merge into the repo first)\n' "$target_path" >&2
      return 1
    fi
    local backup
    backup="$(mktemp "${target_path}.legacy.XXXXXX")"
    cp -p "$target_path" "$backup"
    printf 'Retained original file: %s\n' "$backup"
    local replacement
    replacement="$(mktemp "${target_path}.link.XXXXXX")"
    rm "$replacement"
    if ln -s "$source" "$replacement" && mv -T "$replacement" "$target_path"; then
      return 0
    fi
    [ ! -L "$replacement" ] || rm "$replacement"
    return 1
  fi
  link_path "$source" "$target_path"
}

link_claude() {
  mkdir -p "$HOME/.claude"

  link_path "$repo_root/ai-code-agents/claude/CLAUDE.md" "$HOME/.claude/CLAUDE.md"
  link_path "$repo_root/ai-code-agents/claude/settings.json" "$HOME/.claude/settings.json"
  link_path "$repo_root/ai-code-agents/claude/agents" "$HOME/.claude/agents"
  link_path "$repo_root/ai-code-agents/claude/commands" "$HOME/.claude/commands"
  link_path "$repo_root/ai-code-agents/claude/skills" "$HOME/.claude/skills"
}

link_claude_personal() {
  mkdir -p "$HOME/.claude-personal"

  link_path "$repo_root/ai-code-agents/claude/agents" "$HOME/.claude-personal/agents"
  link_path "$repo_root/ai-code-agents/claude/commands" "$HOME/.claude-personal/commands"
  link_path "$repo_root/ai-code-agents/claude/skills" "$HOME/.claude-personal/skills"
}

link_opencode() {
  mkdir -p "$HOME/.config/opencode/tools"

  link_path "$repo_root/ai-code-agents/opencode/global.opencode.json" "$HOME/.config/opencode/opencode.json"
  link_managed_file "$repo_root/ai-code-agents/opencode/AGENTS.md" "$HOME/.config/opencode/AGENTS.md"
  link_managed_file "$repo_root/ai-code-agents/opencode/cli.json" "$HOME/.config/opencode/cli.json"
  link_path "$repo_root/ai-code-agents/opencode/agents" "$HOME/.config/opencode/agents"
  link_path "$repo_root/ai-code-agents/opencode/commands" "$HOME/.config/opencode/commands"
  link_path "$repo_root/ai-code-agents/opencode/skills" "$HOME/.config/opencode/skills"
  # Shared implementations, without requiring a separate Claude installation.
  link_path "$repo_root/ai-code-agents/claude/local-hooks" "$HOME/.config/opencode/tools/git-hooks"
  link_path "$repo_root/ai-code-agents/opencode/plugins" "$HOME/.config/opencode/plugins"
  link_path "$repo_root/ai-code-agents/opencode/tools/db-readonly.mjs" "$HOME/.config/opencode/tools/db-readonly.mjs"
  link_path "$repo_root/ai-code-agents/opencode/tools/dfwsc-workflow-state.mjs" "$HOME/.config/opencode/tools/dfwsc-workflow-state.mjs"
  python3 "$repo_root/ai-code-agents/opencode/tools/simplify-local-wiring.py"

  if [ "${SETUP_SKIP_NPM:-0}" = 1 ]; then
    printf 'Skipping optional DB wrapper dependencies (SETUP_SKIP_NPM=1).\n'
  elif command -v npm >/dev/null 2>&1; then
    npm install --prefix "$HOME/.config/opencode" better-sqlite3 pg mysql2 mssql
  else
    printf 'npm not found; skipping OpenCode DB wrapper dependencies.\n' >&2
  fi
}

# omp (oh-my-pi) rewrites ~/.omp/agent/config.yml and mcp.json when settings or
# MCP servers change, even through a link, so a repo file would be edited behind
# our back. Seed such a file once from the repo and never replace it.
seed_file_once() {
  local source="$1" target_path="$2"
  if [ -e "$target_path" ] || [ -L "$target_path" ]; then
    if ! cmp -s "$source" "$target_path"; then
      printf 'Left existing %s as is (omp edits it); compare with %s if needed.\n' "$target_path" "$source"
    fi
    return 0
  fi
  cp "$source" "$target_path"
  printf 'Seeded %s from %s (a copy; omp owns it from now on)\n' "$target_path" "$source"
}

# Remove only the two symlinks created by older DFWSC installs. A real directory
# (or a user symlink to another location) is never touched.
cleanup_omp_hook_links() {
  local agent_dir="$1" target_path target
  for target_path in "$agent_dir/hooks" "$agent_dir/local-hooks"; do
    [ -L "$target_path" ] || continue
    target="$(readlink "$target_path")"
    case "$target" in
      "$repo_root/ai-code-agents/claude/hooks"|"$repo_root/ai-code-agents/claude/local-hooks"|*/ai-code-agents/claude/hooks|*/ai-code-agents/claude/local-hooks)
        rm -- "$target_path"
        ;;
    esac
  done
}

# An existing config.yml is never edited here. Make the settings we need take
# effect through omp's own settings command, or print the command to run.
ensure_omp_skill_setting() {
  ensure_omp_setting skills.enableAgentsUser false \
    'Run this so Codex skills in ~/.agents/skills do not load twice'
}

# Set one scalar key through omp unless it already reads back as the wanted value.
ensure_omp_setting() {
  local key="$1" want="$2" why="$3" current
  if command -v omp >/dev/null 2>&1; then
    current="$(omp config get "$key" 2>/dev/null | tr -d '[:space:]')" || current=""
    if [ "$current" = "$want" ]; then
      return 0
    fi
    if omp config set "$key" "$want" >/dev/null 2>&1; then
      printf 'Set %s = %s through omp\n' "$key" "$want"
      return 0
    fi
  fi
  printf '%s: omp config set %s %s\n' "$why" "$key" "$want"
}

# omp finds OPENROUTER_API_KEY and HF_TOKEN in the shell and would use those
# metered providers. Keep both disabled, and keep every entry already listed.
ensure_omp_provider_settings() {
  local key=disabledProviders wanted='["openrouter","huggingface"]' current merged
  local why='Run this so omp cannot fall back to metered providers'
  if command -v omp >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
    current="$(omp config get "$key" 2>/dev/null)" || current=""
    # Prints the full list to write, or nothing when both ids are present.
    # Exit 1 means the value is not a JSON list of strings.
    if merged="$(printf '%s' "$current" | python3 -I -c '
import json, sys
try:
    cur = json.loads(sys.stdin.read())
except ValueError:
    sys.exit(1)
if not isinstance(cur, list) or not all(isinstance(x, str) for x in cur):
    sys.exit(1)
out = cur + [p for p in ("openrouter", "huggingface") if p not in cur]
if out != cur:
    print(json.dumps(out, separators=(",", ":")))
' 2>/dev/null)"; then
      if [ -z "$merged" ]; then
        :
      elif omp config set "$key" "$merged" >/dev/null 2>&1; then
        printf 'Set %s = %s through omp\n' "$key" "$merged"
      else
        printf '%s: omp config set %s %s\n' "$why" "$key" "$merged"
      fi
    else
      printf 'Could not read the current %s; add openrouter and huggingface to it yourself: omp config set %s %s\n' "$key" "$key" "$wanted"
    fi
  else
    printf '%s: omp config set %s %s\n' "$why" "$key" "$wanted"
  fi
  ensure_omp_setting models.noJudge true 'Run this so judge calls stay on the session model provider'
}

link_omp() {
  local agent_dir="$HOME/.omp/agent" omp_src="$repo_root/ai-code-agents/omp" name
  cleanup_omp_hook_links "$agent_dir"
  mkdir -p "$agent_dir"

  link_managed_file "$omp_src/AGENTS.md" "$agent_dir/AGENTS.md"
  link_managed_file "$omp_src/RULES.md" "$agent_dir/RULES.md"
  link_managed_file "$omp_src/APPEND_SYSTEM.md" "$agent_dir/APPEND_SYSTEM.md"
  # omp writes mcp.json itself (/mcp add, enable, disable), so it is a seeded copy.
  seed_file_once "$omp_src/mcp.json" "$agent_dir/mcp.json"
  if [ -e "$agent_dir/config.yml" ] || [ -L "$agent_dir/config.yml" ]; then
    seed_file_once "$omp_src/config.yml" "$agent_dir/config.yml"
    ensure_omp_skill_setting
    ensure_omp_provider_settings
  else
    seed_file_once "$omp_src/config.yml" "$agent_dir/config.yml"
  fi
  # extensions first: it holds the delegate gate and the hook bridge, and a refused skills, commands
  # or agents folder (a real directory of the user's) aborts the rest of setup under set -e.
  link_omp_dir "$omp_src/extensions" "$agent_dir/extensions"
  # OMP gets only the managed, non-Craft subset; Claude keeps the full set.
  link_path "$repo_root/ai-code-agents/omp/skills" "$agent_dir/skills"
  link_path "$repo_root/ai-code-agents/claude/commands" "$agent_dir/commands"
  # Keep bridged Claude assets outside OMP's native hooks discovery paths.
  link_path "$repo_root/ai-code-agents/claude" "$agent_dir/dfwsc-hooks"
  link_omp_dir "$omp_src/agents" "$agent_dir/agents"
  link_omp_dir "$omp_src/scripts" "$agent_dir/scripts"
  link_omp_private_rules "$HOME/.claude/omp/private-all.md" "$agent_dir/rules"
  # Last, so a refusal here leaves everything above linked.
  link_omp_commands "$omp_src/commands" "$HOME/.agents/commands"
}

# The user's private rules for every omp session (subagents too), kept outside this repo. Linked
# only where the file exists. Anything already at the target that is not this link stays.
link_omp_private_rules() {
  local source="$1" rules_dir="$2" target_path="$2/jc-private.md"
  [ -f "$source" ] || return 0
  if { [ -e "$rules_dir" ] || [ -L "$rules_dir" ]; } && [ ! -d "$rules_dir" ]; then
    printf 'Left existing %s as is (not a folder); private rules not linked.\n' "$rules_dir"
    return 0
  fi
  if [ -e "$target_path" ] || [ -L "$target_path" ]; then
    [ "$source" -ef "$target_path" ] || printf 'Left existing %s as is; private rules not linked.\n' "$target_path"
    return 0
  fi
  mkdir -p "$rules_dir"
  ln -s "$source" "$target_path"
}

# Commands only omp should see (Claude Code has its own /ship) go in ~/.agents/commands, which omp
# reads besides its own commands folder. ~/.agents is shared with other tools, so only a link to
# this folder, of this checkout or another, is ever replaced.
link_omp_commands() {
  local source="$1" target_path="$2"
  if [ -d "$source" ] && [ -L "$target_path" ] && ! [ "$source" -ef "$target_path" ]; then
    case "$(readlink "$target_path")" in
      */ai-code-agents/omp/commands) ;;
      *)
        printf 'Refusing to replace existing link: %s\n' "$target_path" >&2
        printf 'Move it aside manually, then rerun setup if you want this repo linked there.\n' >&2
        return 1
        ;;
    esac
  fi
  [ ! -d "$source" ] || mkdir -p "${target_path%/*}"
  link_omp_dir "$source" "$target_path"
}

# Filled in by a separate change; skip rather than leave a dangling link.
link_omp_dir() {
  local source="$1" target_path="$2"
  if [ -d "$source" ]; then
    link_path "$source" "$target_path"
  else
    printf 'No %s yet; skipped %s\n' "$source" "$target_path"
  fi
}

link_codex() {
  mkdir -p "$HOME/.codex" "$HOME/.agents"

  link_path "$repo_root/ai-code-agents/codex/AGENTS.md" "$HOME/.codex/AGENTS.md"
  link_path "$repo_root/ai-code-agents/codex/config.toml" "$HOME/.codex/config.toml"
  link_path "$repo_root/ai-code-agents/codex/agents" "$HOME/.codex/agents"
  link_path "$repo_root/ai-code-agents/codex/prompts" "$HOME/.codex/prompts"
  link_path "$repo_root/ai-code-agents/codex/skills" "$HOME/.agents/skills"
}

link_gemini() {
  mkdir -p "$HOME/.gemini" "$HOME/.agents"

  link_path "$repo_root/ai-code-agents/gemini/GEMINI.md" "$HOME/.gemini/GEMINI.md"
  link_path "$repo_root/ai-code-agents/gemini/agents" "$HOME/.gemini/agents"
  link_path "$repo_root/ai-code-agents/gemini/commands" "$HOME/.gemini/commands"
  link_path "$repo_root/ai-code-agents/codex/skills" "$HOME/.agents/skills"
}

setup_hermes() {
  local skills_dir="$repo_root/ai-code-agents/hermes/skills"
  local hermes_home="${HERMES_HOME:-$HOME/.hermes}"
  local config="$hermes_home/config.yaml"
  local rel="${skills_dir#"$HOME"/}"
  local candidates item

  if [ ! -f "$config" ]; then
    printf 'No Hermes config at %s; install Hermes first, then rerun %s hermes.\n' "$config" "${0##*/}" >&2
    hermes_skipped=1
    return 0
  fi

  # Never edit config.yaml; only report whether the path is already wired in.
  # Only YAML list items count (not comments, other keys, or prefix paths).
  candidates="$skills_dir"
  if [ "$rel" != "$skills_dir" ]; then
    candidates="$candidates
~/$rel
\$HOME/$rel
\${HOME}/$rel"
  fi

  item="$(sed -n -E 's/^[[:space:]]*-[[:space:]]+(.*)$/\1/p' "$config" \
    | sed -E -e 's/[[:space:]]+#.*$//' -e 's/[[:space:]]+$//' \
        -e 's/^"(.*)"$/\1/' -e "s/^'(.*)'\$/\\1/" -e 's#/+$##' || true)"

  if printf '%s\n' "$item" | grep -Fxq -f <(printf '%s\n' "$candidates"); then
    printf 'Hermes already lists %s in skills.external_dirs\n' "$skills_dir"
    return 0
  fi

  printf 'Add this to %s (merge into an existing skills: block; do not duplicate the key):\n\n' "$config"
  printf 'skills:\n  external_dirs:\n    - %s\n\n' "$skills_dir"
  printf 'Then restart the Hermes gateway. This script does not edit config.yaml.\n'
}

case "$target" in
  claude)
    link_claude
    ;;
  claude-personal)
    link_claude_personal
    ;;
  opencode)
    link_opencode
    ;;
  omp)
    link_omp
    ;;
  codex)
    link_codex
    ;;
  gemini)
    link_gemini
    ;;
  hermes)
    setup_hermes
    ;;
  all)
    link_claude
    link_claude_personal
    link_opencode
    link_codex
    if [ -d "${HERMES_HOME:-$HOME/.hermes}" ]; then
      setup_hermes
    fi
    printf 'Gemini is not included in all; run %s gemini explicitly to link ~/.gemini assets.\n' "${0##*/}"
    ;;
  -h|--help|help)
    usage
    exit 0
    ;;
  *)
    usage >&2
    exit 1
    ;;
esac

if [ "$target" = hermes ] && [ "$hermes_skipped" -eq 1 ]; then
  printf 'Skipped hermes: no config.yaml found; nothing was set up.\n'
else
  printf 'Set up %s from %s\n' "$target" "$repo_root"
fi
if [ "$target" != omp ]; then
  printf 'OpenCode watches linked configuration; use /reload if needed. Reload your shell after shell wiring changes. Restart other tools as required.\n'
fi
