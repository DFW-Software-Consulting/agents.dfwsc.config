#!/usr/bin/env bash
# PreToolUse gate: pre-commit checks for `git commit` (not --dry-run).
#   Deny:  secret files being committed (.env, *.pem, *.key, id_rsa*, ...),
#          conflict markers in staged lines, high-confidence secrets in staged
#          content or in the commit message.
#   Warn:  commit subject format, only where the repo already follows
#          type(scope): description (commitlint config or conventional history).
# Applies to the main session AND subagents.
#
# Register on PreToolUse with matcher `Bash`.
#
# Reads the command with the shared walker (_cmd_dirs.py), in the directory it
# runs in (payload cwd, `cd`, `pushd`, `git -C`, `env -C`, plain variable
# assignments, GIT_DIR=, `bash -c`/`eval` bodies). A commit whose directory cannot
# be established is denied (write the directory literally); a bare `mktemp -d`
# directory is allowed; the message secret scan runs whatever the directory.
# Without _cmd_dirs.py the previous literal-directory scan runs.
# Only read-only git queries, inside a small time budget. Bad input, missing
# jq/python3 or a failed checker deny what could be a commit and allow the rest;
# missing git or an unparseable command allows.
#
# Config (data only, never sourced): ${CLAUDE_GIT_GATES_CONF:-~/.claude/git-gates.conf};
# ALLOW_PATHS exempts files from the file and content rules. See git-gates.conf.example.
# Escape hatch, shared with git-guard: CLAUDE_GIT_GUARD=off, or touch
# ~/.claude/git-guard.off (path overridable with CLAUDE_GIT_GUARD_OFF_FILE; expires
# after 12 hours). If _gate-common.sh is missing the gate stays ON.
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
# Text goes to grep and jq through process substitution, never a pipe or here-string: under
# pipefail an early match can read as no match, and a here-string may need a temp file.
_gate_dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)"
source "$_gate_dir/_gate-common.sh" 2>/dev/null
oversize_words=""
if declare -F gate_read >/dev/null; then gate_read; else payload="$(cat)"; fi
CG_OFF_FILE="${CLAUDE_GIT_GUARD_OFF_FILE:-$HOME/.claude/git-guard.off}"
if source "$_gate_dir/_gate-common.sh" 2>/dev/null; then
  cg_off_state() { gate_off_file_state_for "$CG_OFF_FILE"; }
else
  cg_off_state() { echo none; }
fi
# What cannot be judged is denied when it could concern this gate, else allowed.
cannot_judge() {  # WHY TEXT
  [ "${CLAUDE_GIT_GUARD:-on}" = "off" ] && exit 0
  [ "$(cg_off_state)" = "fresh" ] && exit 0
  gate_has "$2" git commit && gate_fault_deny commit-gate "$1"
  exit 0
}
if [ -n "$oversize_words" ]; then
  if gate_has "$oversize_words" '\bgit\b' '\bcommit\b'; then
    [ "${CLAUDE_GIT_GUARD:-on}" = "off" ] && exit 0
    [ "$(cg_off_state)" = "fresh" ] && exit 0
    gate_oversize_deny commit-gate
  fi
  exit 0
fi
command -v jq >/dev/null 2>&1 || cannot_judge "jq is missing" "$(gate_raw "$payload")"
jq -e 'type == "object"' >/dev/null 2>&1 < <(printf '%s' "$payload" 2>/dev/null) \
  || cannot_judge "the hook payload could not be read" "$(gate_raw "$payload")"

command_str="$(jq -r '.tool_input.command // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null)" \
  || cannot_judge "the hook payload could not be read" "$(gate_raw "$payload")"
[ -n "$command_str" ] || exit 0
# Cheap prefilter: needs both a `git` word and the word commit.
grep -qw git < <(printf '%s' "$command_str" 2>/dev/null) || exit 0
grep -qw commit < <(printf '%s' "$command_str" 2>/dev/null) || exit 0
command -v python3 >/dev/null 2>&1 || cannot_judge "python3 is missing" "$command_str"
command -v git >/dev/null 2>&1 || exit 0

[ "${CLAUDE_GIT_GUARD:-on}" = "off" ] && exit 0
off_state="$(cg_off_state)"
[ "$off_state" = "fresh" ] && exit 0

note=""
[ "$off_state" = "stale" ] && note="Note: the git-guard.off escape hatch expired (older than 12 hours) and is being ignored; touch it again to re-enable."
cwd="$(jq -r '.cwd // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null)"
out="$(CMD_STDIN=1 NOTE="$note" \
  python3 "$_gate_dir/_commit-gate-check.py" 2>/dev/null < <(printf '%s\0%s' "$cwd" "$command_str" 2>/dev/null))" \
  || cannot_judge "the commit-gate checker could not run" "$command_str"
[ -n "$out" ] && printf '%s\n' "$out"
exit 0
