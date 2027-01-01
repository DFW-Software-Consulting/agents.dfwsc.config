#!/usr/bin/env bash
# PreToolUse hook: before `git push` or `gh pr create`, the HEAD commit should
# have a passing check record (stamp) written by run-checks.sh (git-verify).
# Applies to the main session AND subagents. Register on PreToolUse, matcher `Bash`.
#
# Read-only: never runs checks, never changes a repository. No stamp needed
# when the repo has no checks, or every change since the base is documentation.
# Not pushed: --dry-run/-n, --delete/-d, tags-only, a ref that is not the
# current branch, `gh pr create --repo`.
# Context docs: when HEAD has docs/context/INDEX.md, a branch that changes code but
# nothing under docs/context/ is also denied/warned (even with no checks or a valid
# stamp), unless a commit since the base has a `Context-Docs: <text>` line. Docs-only
# branches and an undeterminable base are exempt. Both reasons share one message.
# Unknown directory: when the directory a push or `gh pr create` runs in cannot
# be established (cd/pushd/-C with a variable or substitution, any --git-dir,
# --work-tree, GIT_DIR= or GIT_WORK_TREE= on a push, `cd -`, popd, a `bash -c`/
# `sh -c`/`eval` body doing so) the gate denies/warns ("could not tell which
# repository ... write the directory literally"); dry-run, delete (also `:ref`)
# and tags-only stay exempt. A variable resolves only from a standalone literal
# assignment certain to have run (never a prefix assignment or a conditional one).
# This gate has its own walker so the shared scanner stays unchanged; the variable
# handling is meant to move into the shared scanner in a follow-up.
# Known limits: bash -c/eval nesting over 3 levels (a line the walker cannot parse that holds a push is an unknown directory),
# git aliases and find -exec/ssh wrappers are not
# followed; a `cd` to a missing directory or after `false &&` is followed as if
# it ran (as before); word splitting under a changed IFS is not modelled.
#
# Review: with REVIEW_MODE=warn|deny the HEAD commit also needs a recorded, passing code review
# (record-review.sh); docs-only branches and an empty branch diff are exempt. A review still counts
# for the same branch diff after an amended message, or after a merge or rebase of main when main
# changed none of the files the branch changed.
# Mode (data file, never sourced): ${CLAUDE_CHECKS_GATE_CONF:-~/.claude/checks-gate.conf}
#   MODE=warn|deny (default warn), DENY_AFTER=YYYY-MM-DD (deny from that date).
#   REVIEW_MODE=off|warn|deny (default off; its own mode, a deny in either part denies).
# warn prints a systemMessage plus additionalContext and allows; deny denies.
# Bad input, missing jq/python3 or a failed checker deny what could be a push or a new PR and
# allow the rest. Escape hatch: CLAUDE_CHECKS_GATE=off.
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
# Text goes to grep and jq through process substitution, never a pipe or here-string: under
# pipefail an early match can read as no match, and a here-string may need a temp file.
[ "${CLAUDE_CHECKS_GATE:-on}" = "off" ] && exit 0
_gate_dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)"
source "$_gate_dir/_gate-common.sh" 2>/dev/null
oversize_words=""
if declare -F gate_read >/dev/null; then gate_read; else payload="$(cat)"; fi
# What cannot be judged is denied when it could concern this gate, else allowed.
cannot_judge() {  # WHY TEXT
  { gate_has "$2" git push || gate_has "$2" 'gh' 'pr' 'create'; } && gate_fault_deny checks-gate "$1"
  exit 0
}
if [ -n "$oversize_words" ]; then
  if gate_has "$oversize_words" '\bgit\b' '\bpush\b' || gate_has "$oversize_words" '\bgh\b' '\bpr\b' '\bcreate\b'; then
    gate_oversize_deny checks-gate
  fi
  exit 0
fi
command -v jq >/dev/null 2>&1 || cannot_judge "jq is missing" "$(gate_raw "$payload")"
jq -e 'type == "object"' >/dev/null 2>&1 < <(printf '%s' "$payload" 2>/dev/null) \
  || cannot_judge "the hook payload could not be read" "$(gate_raw "$payload")"
command_str="$(jq -r '.tool_input.command // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null)" \
  || cannot_judge "the hook payload could not be read" "$(gate_raw "$payload")"
[ -n "$command_str" ] || exit 0
# Cheap prefilter: neither `git` nor `gh` as a word.
grep -qwE 'git|gh' < <(printf '%s' "$command_str" 2>/dev/null) || exit 0
command -v python3 >/dev/null 2>&1 || cannot_judge "python3 is missing" "$command_str"
command -v git >/dev/null 2>&1 || exit 0
cwd="$(jq -r '.cwd // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null)"
out="$(CMD_STDIN=1 GATE_HOME="$HOME" \
  python3 -B "$_gate_dir/_checks-gate-check.py" 2>/dev/null < <(printf '%s\0%s' "$cwd" "$command_str" 2>/dev/null))" \
  || cannot_judge "the checks-gate checker could not run" "$command_str"
[ -n "$out" ] && printf '%s\n' "$out"
exit 0
