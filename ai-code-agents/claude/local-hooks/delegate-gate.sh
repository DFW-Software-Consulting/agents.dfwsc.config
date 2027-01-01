#!/usr/bin/env bash
# PreToolUse gate: the main session may not edit files directly, so the work
# goes to a subagent. Subagent tool calls carry agent_id in the hook input;
# main-session calls don't. Escape hatch: touch ~/.claude/delegate-gate.off
# or launch with CLAUDE_DELEGATE_GATE=off (the off-file expires after 12 hours;
# see _gate-common.sh).
#
# Also usable on the Bash tool: in the main session, high-confidence file
# writes (redirects, tee, sed -i / perl -i / awk -i inplace) are denied too.
# Deliberately out of scope: cp, mv, rm, git, package managers, and
# interpreters writing files. This closes an obvious bypass; it is not a
# sandbox. Parsing lives in _bash-write-check.py and fails open.
#
# A target held in a variable is judged like the literal path when the variable
# is set by a plain literal assignment certain to have run on the same line
# (the shared walker's rule, _cmd_dirs.py), and the same goes for writes inside
# `bash -c`, `sh -c`, `eval` and `env -S` bodies (three deep). A target that
# still cannot be resolved (`f=$(mktemp); cmd > "$f"`, an environment variable,
# a loop variable) stays ALLOWED. This is deliberate: writing to a temporary
# file through a variable is an everyday pattern, and this gate does not deny
# on an unknown target. Without _cmd_dirs.py only literal targets are judged.
# Limits: a relative write target is judged as written, so `cd <allowed dir> &&
# echo hi > notes.md` is denied in the main session (also inside a body); cp,
# mv, install, dd, truncate, touch, mkdir and rm are not treated as writes (with
# a literal path or a variable); an unexported outer variable is assumed visible
# inside a single-quoted body. If the shared walker cannot be loaded, one line
# goes to standard error and only literal targets are judged.
#
# Also on the Bash tool: in the main session, tests, lint, typecheck and builds
# are denied, so their noisy output stays out of the main context and the
# command goes to the check agent (model haiku). _bash-checks-check.py reads the
# line with the same tokenizer and walker as the write check, judges words in
# command position only (so `grep -r "npm test"`, a commit message or here-document
# text pass), sees through `cd X &&`, env assignments, env/time/timeout/nice/sudo
# wrappers, options before the subcommand and `bash -c`/`eval` bodies, and allows
# --help/--version queries, dev servers, installs and every craft-stack command.
# Covered tools and script-name rule: see the helper's header. Limits: a command
# inside double quotes, a command word from an expansion, an unknown value-taking
# option before the subcommand and a script merely resembling a check name
# (`npm run verify`) are not seen; a parse error, a missing python3 or a missing
# helper allows. The same off switch disables it. Subagents are unaffected.
set -uo pipefail
# Text goes to grep through process substitution, never a pipe: under
# pipefail an early match can read as no match.
_gate_dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)"
if ! source "$_gate_dir/_gate-common.sh" 2>/dev/null; then
  # Shared file unavailable: behave as gate ON.
  gate_is_off() { return 1; }
  gate_expired_note() { :; }
fi
oversize_words=""
if declare -F gate_read >/dev/null; then gate_read; else payload="$(cat)"; fi
gate_is_off && exit 0

agent_id="$(jq -r '.agent_id // empty' <<<"$payload")"
[ -n "$agent_id" ] && exit 0

WRITE_RE='>|\btee\b|\b(sed|perl|awk|gawk)\b'
CHECK_RE='(npm|pnpm|yarn|bun) +(t|tst)\b|\bcargo\b|test|build|lint|check|e2e|vitest|jest|cypress|\btsc\b|eslint|biome|prettier|mypy|ruff|clippy|\bvet\b|\bdbt\b|run-checks|run-tests'
deny() {
  local note; note="$(gate_expired_note)"
  jq -n --arg r "${1:0:4000}" --arg n "$note" '{
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: ($r + (if $n != "" then " " + $n else "" end))
    }
  }'
  exit 0
}
if [ -n "$oversize_words" ]; then
  # a subagent is unaffected
  grep -qx agent_id < <(printf '%s' "$oversize_words" 2>/dev/null) && exit 0
  if grep -qiE "$WRITE_RE|$CHECK_RE" < <(printf '%s' "$oversize_words" 2>/dev/null); then
    deny "Delegation gate: the command is too large to check; put the content in a file with the file tool and run a short command that reads it."
  fi
  exit 0
fi

scratch="$(jq -r '.scratchpad_dir // empty' <<<"$payload")"

# Bash calls: tool_name is "Bash" (fall back to tool_input.command being present).
tool_name="$(jq -r '.tool_name // empty' <<<"$payload")"
command_str="$(jq -r '.tool_input.command // empty' <<<"$payload")"
if [ "$tool_name" = "Bash" ] || [ -n "$command_str" ]; then
  [ -z "$command_str" ] && exit 0
  # Cheap prefilters so ordinary read-only commands skip python startup.
  want_write=0; want_check=0
  grep -qE "$WRITE_RE" < <(printf '%s' "$command_str" 2>/dev/null) && want_write=1
  grep -qE "$CHECK_RE" < <(printf '%s' "$command_str" 2>/dev/null) && want_check=1
  [ "$want_write" = 0 ] && [ "$want_check" = 0 ] && exit 0
  command -v python3 >/dev/null 2>&1 || exit 0
  started=$SECONDS
  if [ "$want_write" = 1 ]; then
    target="$(CMD_STDIN=1 GATE_HOME="$HOME" GATE_SCRATCH="$scratch" \
      python3 "$_gate_dir/_bash-write-check.py" < <(printf '%s' "$command_str" 2>/dev/null))" || target=""
    [ -n "$target" ] && deny "Delegation gate: the main session does not write files, including through Bash. Writes go through a subagent (Agent tool, usually executor; pick the smallest model that fits). Escape hatch: touch ~/.claude/delegate-gate.off (expires after 12 hours) or launch with CLAUDE_DELEGATE_GATE=off. Blocked write target: $target"
  fi
  if [ "$want_check" = 1 ] && [ -f "$_gate_dir/_bash-checks-check.py" ]; then
    left=$((4 - (SECONDS - started)))   # the two checkers share one deadline
    [ "$left" -ge 1 ] || left=1
    blocked_cmd="$(CMD_STDIN=1 GATE_HOME="$HOME" CLAUDE_GATE_DEADLINE="${CLAUDE_GATE_DEADLINE:-$left}" \
      python3 "$_gate_dir/_bash-checks-check.py" 2>/dev/null < <(printf '%s' "$command_str" 2>/dev/null))" || blocked_cmd=""
    [ -n "$blocked_cmd" ] && deny "Delegation gate: the main session does not run tests, lint, typecheck or builds; their output is long and noisy. Dispatch the check agent (Agent tool, model haiku) to run it and report the result; use executor when a build needs fixes. Escape hatch: touch ~/.claude/delegate-gate.off (expires after 12 hours) or launch with CLAUDE_DELEGATE_GATE=off. Blocked command: $blocked_cmd"
  fi
  exit 0
fi

path="$(jq -r '.tool_input.file_path // .tool_input.notebook_path // empty' <<<"$payload")"

# Config, memory, plans, the session scratchpad and the Craft Stack runtime
# folder (*/.craft/runtime/*, where its stop gate asks for the reply draft)
# stay writable. (The Bash path also accepts a relative .craft/runtime/*.)
case "$path" in
  "$HOME"/.claude/*|"$HOME"/.claude-personal/*|*/.claude/*|*/.craft/runtime/*) exit 0 ;;
esac
if [ -n "$scratch" ] && [[ "$path" == "$scratch"/* ]]; then
  exit 0
fi

deny "Delegation gate: the main session does not edit files. Hand this to a subagent (Agent tool, usually executor) and pick the smallest model that fits, per CLAUDE.md. Blocked path: $path"
