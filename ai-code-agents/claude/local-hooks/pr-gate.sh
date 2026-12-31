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
# Fails open: bad input, missing jq/python3/git, an unparseable command, any error.
#
# Config (data only, never sourced): ${CLAUDE_GIT_GATES_CONF:-~/.claude/git-gates.conf};
# see git-gates.conf.example. Escape hatch: CLAUDE_PR_GATE=off.
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
# Text goes to grep and jq through process substitution, never a pipe or here-string: under
# pipefail an early match can read as no match, and a here-string may need a temp file.
payload="$(cat)"
command -v jq >/dev/null 2>&1 || exit 0
jq -e 'type == "object"' >/dev/null 2>&1 < <(printf '%s' "$payload" 2>/dev/null) || exit 0

command_str="$(jq -r '.tool_input.command // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null)"
[ -n "$command_str" ] || exit 0
# Cheap prefilter: needs a `gh` word.
grep -qw gh < <(printf '%s' "$command_str" 2>/dev/null) || exit 0
command -v python3 >/dev/null 2>&1 || exit 0
command -v git >/dev/null 2>&1 || exit 0
[ "${CLAUDE_PR_GATE:-on}" = "off" ] && exit 0

_gate_dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)"
cwd="$(jq -r '.cwd // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null)"
CMD_STDIN=1 CWD="$cwd" python3 "$_gate_dir/_pr-gate-check.py" 2>/dev/null < <(printf '%s' "$command_str" 2>/dev/null) || true
exit 0
