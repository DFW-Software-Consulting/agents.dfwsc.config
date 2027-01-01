#!/usr/bin/env bash
# PreToolUse gate: checks on `gh pr create`, `gh issue create` and `gh pr edit`
# (when it carries a body).
#   Always deny:  gh pr create from a head branch that is not pushed and in sync
#                 (judged from the local tracking ref, no network); a high-confidence
#                 secret in the title or body.
#   By mode:      missing sections from the repository's PR/issue template (or the
#                 SOP template for SOP_REPOS), unfilled template placeholders, a
#                 diff over the size cap without a Split plan or LOC-exception.
#                 PR_GATE_MODE=warn (default) allows with a message; deny denies;
#                 PR_GATE_DENY_AFTER=YYYY-MM-DD forces deny from that date.
# Applies to the main session AND subagents.
#
# Register on PreToolUse with matcher `Bash`.
#
# Skips commands whose body cannot be judged (--web, --fill, --fill-first,
# --template, unreadable body). A repository override (-R/--repo, GH_REPO) naming
# another repository gets the secret rule only; its branch, template and diff
# rules read the directory's repository. An explicit GIT_DIR is judged. Commands and directories come from the
# shared walker (_cmd_dirs.py). With a directory that cannot be established,
# `gh pr create` is denied (write the directory literally) except in the skipped
# forms and --head owner:branch/-R; secrets in the title or body are judged from
# the text whatever the directory; template, placeholder and size rules are
# skipped (the secret rule also runs in the skipped forms). Without _cmd_dirs.py
# the previous literal-directory scan runs. Only read-only git queries, inside a small time budget, no network.
# Bad input, missing jq/python3 or a failed checker deny what could be a gh create or edit and
# allow the rest; missing git or an unparseable command allows.
#
# Config (data only, never sourced): ${CLAUDE_GIT_GATES_CONF:-~/.claude/git-gates.conf};
# see git-gates.conf.example. Escape hatch: CLAUDE_PR_GATE=off.
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
# Text goes to grep and jq through process substitution, never a pipe or here-string: under
# pipefail an early match can read as no match, and a here-string may need a temp file.
_gate_dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)"
source "$_gate_dir/_gate-common.sh" 2>/dev/null
oversize_words=""
if declare -F gate_read >/dev/null; then gate_read; else payload="$(cat)"; fi
# What cannot be judged is denied when it could concern this gate, else allowed.
cannot_judge() {  # WHY TEXT
  [ "${CLAUDE_PR_GATE:-on}" = "off" ] && exit 0
  gate_has "$2" gh 'pr|issue' 'create|edit' && gate_fault_deny pr-gate "$1"
  exit 0
}
if [ -n "$oversize_words" ]; then
  if gate_has "$oversize_words" '\bgh\b' '\b(pr|issue)\b' '\b(create|edit)\b'; then
    [ "${CLAUDE_PR_GATE:-on}" = "off" ] && exit 0
    gate_oversize_deny pr-gate
  fi
  exit 0
fi
command -v jq >/dev/null 2>&1 || cannot_judge "jq is missing" "$(gate_raw "$payload")"
jq -e 'type == "object"' >/dev/null 2>&1 < <(printf '%s' "$payload" 2>/dev/null) \
  || cannot_judge "the hook payload could not be read" "$(gate_raw "$payload")"

command_str="$(jq -r '.tool_input.command // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null)" \
  || cannot_judge "the hook payload could not be read" "$(gate_raw "$payload")"
[ -n "$command_str" ] || exit 0
# Cheap prefilter: needs a `gh` word.
grep -qw gh < <(printf '%s' "$command_str" 2>/dev/null) || exit 0
command -v python3 >/dev/null 2>&1 || cannot_judge "python3 is missing" "$command_str"
command -v git >/dev/null 2>&1 || exit 0
[ "${CLAUDE_PR_GATE:-on}" = "off" ] && exit 0

cwd="$(jq -r '.cwd // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null)"
out="$(CMD_STDIN=1 python3 "$_gate_dir/_pr-gate-check.py" 2>/dev/null < <(printf '%s\0%s' "$cwd" "$command_str" 2>/dev/null))" \
  || cannot_judge "the pr-gate checker could not run" "$command_str"
[ -n "$out" ] && printf '%s\n' "$out"
exit 0
