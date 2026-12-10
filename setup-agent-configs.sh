#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf 'Usage: %s [claude|claude-personal|opencode|codex|gemini|hermes|plannotator|all]\n' "${0##*/}"
}

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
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

install_opencode_model_profiles() {
  local script="$repo_root/ai-code-agents/opencode/tools/model-profile.sh"
  local bin_dir="$HOME/.local/bin"
  local zshrc="$HOME/.zshrc"
  local begin_marker="# >>> agents.dfwsc.config opencode mixed profile >>>"
  local end_marker="# <<< agents.dfwsc.config opencode mixed profile <<<"
  local block
  local profile_command

  chmod +x "$script"
  mkdir -p "$bin_dir"

  for profile_command in opencode-codex opencode-go opencode-claude; do
    link_path "$script" "$bin_dir/$profile_command"
  done

  block=$(cat <<EOF
$begin_marker
_OC_MODEL_PROFILE="$script"
opencode() {
  "\$_OC_MODEL_PROFILE" mixed "\$@"
}
$end_marker
EOF
)

  touch "$zshrc"
  if grep -Fq "$begin_marker" "$zshrc"; then
    python3 - "$zshrc" "$begin_marker" "$end_marker" "$block" <<'PY'
from pathlib import Path
import sys

path = Path(sys.argv[1])
begin = sys.argv[2]
end = sys.argv[3]
block = sys.argv[4]
text = path.read_text()
start = text.index(begin)
finish = text.index(end, start) + len(end)
path.write_text(text[:start] + block + text[finish:])
PY
  else
    printf '\n%s\n' "$block" >> "$zshrc"
  fi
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
  link_path "$repo_root/ai-code-agents/opencode/agents" "$HOME/.config/opencode/agents"
  link_path "$repo_root/ai-code-agents/opencode/commands" "$HOME/.config/opencode/commands"
  link_path "$repo_root/ai-code-agents/opencode/skills" "$HOME/.config/opencode/skills"
  # Shared implementations, without requiring a separate Claude installation.
  link_path "$repo_root/ai-code-agents/claude/local-hooks" "$HOME/.config/opencode/tools/git-hooks"
  link_path "$repo_root/ai-code-agents/opencode/plugins" "$HOME/.config/opencode/plugins"
  link_path "$repo_root/ai-code-agents/opencode/tools/db-readonly.mjs" "$HOME/.config/opencode/tools/db-readonly.mjs"
  link_path "$repo_root/ai-code-agents/opencode/tools/dfwsc-workflow-state.mjs" "$HOME/.config/opencode/tools/dfwsc-workflow-state.mjs"
  install_opencode_model_profiles

  if command -v npm >/dev/null 2>&1; then
    npm install --prefix "$HOME/.config/opencode" better-sqlite3 pg mysql2 mssql
  else
    printf 'npm not found; skipping OpenCode DB wrapper dependencies.\n' >&2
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

install_plannotator() {
  if command -v plannotator >/dev/null 2>&1; then
    printf 'Plannotator already installed: %s\n' "$(command -v plannotator)"
    return
  fi

  curl -fsSL https://plannotator.ai/install.sh | bash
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
  codex)
    link_codex
    ;;
  gemini)
    link_gemini
    ;;
  hermes)
    setup_hermes
    ;;
  plannotator)
    install_plannotator
    ;;
  all)
    link_claude
    link_claude_personal
    link_opencode
    link_codex
    if [ -d "${HERMES_HOME:-$HOME/.hermes}" ]; then
      setup_hermes
    fi
    install_plannotator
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
printf 'Restart Claude Code/OpenCode/Codex (and the Hermes gateway, if used) after changing linked config files.\n'
