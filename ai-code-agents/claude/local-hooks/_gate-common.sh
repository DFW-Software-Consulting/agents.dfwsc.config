#!/usr/bin/env bash
# Shared by delegate-gate.sh, delegate-reminder.sh, require-agent-model.sh and
# worktree-gate.sh (which uses gate_off_file_state_for with its own off-file).
# Sourced, not executed. Decides whether the delegation gate is switched off.
#
# Gate is off when CLAUDE_DELEGATE_GATE=off, or when the off-file exists AND
# was modified less than GATE_OFF_TTL_SECONDS ago. A stale off-file is ignored
# (never deleted); `touch` it again to re-enable direct mode.
# The off-file path can be overridden with CLAUDE_DELEGATE_GATE_OFF_FILE.

GATE_OFF_TTL_SECONDS=$((12 * 60 * 60))
GATE_OFF_FILE="${CLAUDE_DELEGATE_GATE_OFF_FILE:-$HOME/.claude/delegate-gate.off}"

# Prints: none | fresh | stale, for the off-file at path $1.
gate_off_file_state_for() {
  local f="$1"
  # Only a regular file, or a symlink resolving to one, can be an off-file; it
  # is judged by the target's mtime (stat -L). A directory, a dangling link or
  # any other file type counts as no file.
  [ -f "$f" ] || { echo none; return; }
  local mtime now
  mtime="$(stat -L -c %Y "$f" 2>/dev/null)" || { echo none; return; }
  now="$(date +%s)"
  local age=$((now - mtime))
  # A future mtime is not trusted: treat as gate ON (stale).
  if [ "$age" -ge 0 ] && [ "$age" -lt "$GATE_OFF_TTL_SECONDS" ]; then echo fresh; else echo stale; fi
}

# Prints: none | fresh | stale (delegation gate's off-file).
gate_off_file_state() { gate_off_file_state_for "$GATE_OFF_FILE"; }

gate_is_off() {
  [ "${CLAUDE_DELEGATE_GATE:-on}" = "off" ] && return 0
  [ "$(gate_off_file_state)" = "fresh" ]
}

# Prints a one-line note only when an off-file exists but has expired.
gate_expired_note() {
  [ "$(gate_off_file_state)" = "stale" ] || return 0
  echo "Note: the delegate-gate.off escape hatch expired (older than 12 hours) and is being ignored; touch it again to re-enable direct mode."
}

# For a gate that cannot judge a call (jq or python3 missing, unreadable payload, failed
# checker): it denies what could concern it and allows the rest. None of this needs jq or python.
# gate_has TEXT REGEX...: true when TEXT matches every REGEX (case-insensitive).
gate_has() {
  local text="$1" re
  shift
  for re in "$@"; do
    grep -qiE -e "$re" < <(printf '%s' "$text" 2>/dev/null) || return 1
  done
}
# The raw payload without its path fields, which are not the command.
gate_raw() { sed -E 's/"(transcript_path|cwd|session_id)" *: *"[^"]*"//g' < <(printf '%s' "$1" 2>/dev/null); }
# gate_fault_deny GATE WHY (both are fixed text written by the gate: no quotes or backslashes).
gate_fault_deny() {
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s (cannot-judge): %s, so this command cannot be checked. Install or repair what is missing, or run the command yourself with ! at the prompt."}}\n' "$1" "$2"
}

# A command past this many bytes cannot be judged well inside the host's hook timeout on a
# loaded machine, and a hook that overruns does not block the call: deny it at once instead.
GATE_MAX_BYTES=3000000
# Reads the hook payload from stdin into `payload`. Past the limit the shell never holds it:
#   a command payload: `payload` is empty and `oversize_words` lists the words found in it
#     (first line "oversized"), for the gate to deny on or to allow;
#   any other (file content): `payload` is the same JSON without the content fields.
gate_read() {
  local LC_ALL=C chunk
  oversize_words=""
  chunk="$(head -c "$((GATE_MAX_BYTES + 1))"; printf x)"
  chunk="${chunk%x}"
  if [ "${#chunk}" -le "$GATE_MAX_BYTES" ]; then
    payload="$chunk"
  elif grep -qE '"command" *:' < <(printf '%s' "$chunk" 2>/dev/null); then
    payload=""
    # no python3, or a failed scan: every word counts as present
    oversize_words="$({ printf '%s' "$chunk"; cat; } | python3 -I -S -B "$_gate_dir/_oversize.py" 2>/dev/null)" \
      || oversize_words="oversized git gh push commit tag pr create edit merge test >"
  elif command -v jq >/dev/null 2>&1; then
    payload="$({ printf '%s' "$chunk"; cat; } \
      | jq -c 'del(.tool_input.content, .tool_input.new_string, .tool_input.old_string, .tool_input.new_source, .tool_input.edits)' 2>/dev/null)"
  else
    payload="$chunk$(cat)"
  fi
}
# gate_oversize_deny GATE (fixed text written by the gate).
gate_oversize_deny() {
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s (too-large): the command is too large to check; put the content in a file with the file tool and run a short command that reads it."}}\n' "$1"
}
