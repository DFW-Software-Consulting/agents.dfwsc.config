#!/usr/bin/env bash
# PreToolUse gate: three hard git rules from the git-workflow skill.
#   1. No bypassing repository hooks (--no-verify, commit -n, HUSKY=0 /
#      SKIP= on commit or push, -c core.hooksPath= on commit or push).
#   2. No force pushes (--force, -f, --force-with-lease, --force-if-includes,
#      "+" refspecs; the list lives in FORCE_FLAGS in _git-guard-check.py).
#   3. No pushes to the default branch (explicit destination, bare push while
#      on it, --all, --mirror).
# A lease-only force push (--force-with-lease / --force-if-includes) is denied
# without a valid check stamp for HEAD and otherwise answered with "ask".
# Applies to the main session AND subagents.
#
# Register on PreToolUse with matcher `Bash`.
#
# Judged per git command by the shared quote-aware walker (_cmd_dirs.py), in the
# directory the command runs in (payload cwd, `cd`, `git -C`, `env -C`, plain
# variable assignments certain to have run). Commands inside bash -c/sh -c/eval/
# env -S bodies (3 levels, escaped quotes unescaped), behind prefixes such as
# timeout/nice/stdbuf/setsid/ionice/doas/env -S, with GIT_DIR=/--git-dir and the
# like, and in text fed to a shell (`x | bash`, a here-string or here-document)
# are judged too. The rules that need no repository always apply; with an
# unknown directory the default-branch rule denies a push naming main or
# master or no destination. A line over the analysis budget is not analysed: every
# push on it that is not a dry run is denied, as are the rules that need no
# repository. Runs only read-only git queries. When it cannot judge (bad input,
# missing jq/python3, failed checker) it denies what could concern it and allows
# the rest. An unparseable top-level command is allowed.
# Escape hatch: CLAUDE_GIT_GUARD=off, or touch ~/.claude/git-guard.off (path
# overridable with CLAUDE_GIT_GUARD_OFF_FILE); the off-file expires after 12
# hours (see _gate-common.sh). If _gate-common.sh is missing the guard stays ON.
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
# Text goes to grep and jq through process substitution, never a pipe or here-string: under
# pipefail an early match can read as no match, and a here-string may need a temp file.
_gate_dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)"
source "$_gate_dir/_gate-common.sh" 2>/dev/null
oversize_words=""
if declare -F gate_read >/dev/null; then gate_read; else payload="$(cat)"; fi
GG_OFF_FILE="${CLAUDE_GIT_GUARD_OFF_FILE:-$HOME/.claude/git-guard.off}"
if source "$_gate_dir/_gate-common.sh" 2>/dev/null; then
  gg_off_state() { gate_off_file_state_for "$GG_OFF_FILE"; }
else
  # Shared file unavailable: behave as guard ON.
  gg_off_state() { echo none; }
fi
# What cannot be judged is denied when it could concern this gate, else allowed.
cannot_judge() {  # WHY TEXT
  [ "${CLAUDE_GIT_GUARD:-on}" = "off" ] && exit 0
  [ "$(gg_off_state)" = "fresh" ] && exit 0
  gate_has "$2" git 'push|--no-verify|hooksPath|HUSKY|SKIP=|commit' && gate_fault_deny git-guard "$1"
  exit 0
}
if [ -n "$oversize_words" ]; then
  if gate_has "$oversize_words" '\bgit\b' 'push|--no-verify|hooksPath|HUSKY|SKIP=|commit'; then
    [ "${CLAUDE_GIT_GUARD:-on}" = "off" ] && exit 0
    [ "$(gg_off_state)" = "fresh" ] && exit 0
    gate_oversize_deny git-guard
  fi
  exit 0
fi
command -v jq >/dev/null 2>&1 || cannot_judge "jq is missing" "$(gate_raw "$payload")"
jq -e 'type == "object"' >/dev/null 2>&1 < <(printf '%s' "$payload" 2>/dev/null) \
  || cannot_judge "the hook payload could not be read" "$(gate_raw "$payload")"

command_str="$(jq -r '.tool_input.command // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null)" \
  || cannot_judge "the hook payload could not be read" "$(gate_raw "$payload")"
[ -n "$command_str" ] || exit 0
# Cheap prefilter: no `git` word, nothing to judge.
grep -qw git < <(printf '%s' "$command_str" 2>/dev/null) || exit 0
command -v python3 >/dev/null 2>&1 || cannot_judge "python3 is missing" "$command_str"
[ "${CLAUDE_GIT_GUARD:-on}" = "off" ] && exit 0
off_state="$(gg_off_state)"
[ "$off_state" = "fresh" ] && exit 0

cwd="$(jq -r '.cwd // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null)"
hit="$(CMD_STDIN=1 GATE_HOME="$HOME" \
  python3 "$_gate_dir/_git-guard-check.py" 2>/dev/null < <(printf '%s\0%s' "$cwd" "$command_str" 2>/dev/null))" \
  || cannot_judge "the git-guard checker could not run" "$command_str"
[ -n "$hit" ] || exit 0
rule="${hit%%$'\t'*}"
why="${hit#*$'\t'}"
why="${why:0:4000}"   # jq takes it as an argument, which has a size limit

if [ "$rule" = "lease-ask" ]; then
  jq -n --arg r "git-guard (force-with-lease): $why" '{
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason: $r
    }
  }'
  exit 0
fi

note=""
[ "$off_state" = "stale" ] && note="Note: the git-guard.off escape hatch expired (older than 12 hours) and is being ignored; touch it again to re-enable."
jq -n --arg r "git-guard ($rule): $why If JC explicitly asked for this exact action, he can run: touch ~/.claude/git-guard.off (valid 12 hours) or launch with CLAUDE_GIT_GUARD=off." --arg n "$note" '{
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: ($r + (if $n != "" then " " + $n else "" end))
  }
}'
exit 0
