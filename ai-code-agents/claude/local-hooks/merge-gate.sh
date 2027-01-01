#!/usr/bin/env bash
# PreToolUse gate: a pull request is merged only after the person typed the
# approval phrase for that exact pull request and head commit.
#   Phrase (a whole message, typed by the person):  merge OWNER/REPO#N <sha7+>
#   Valid 24 hours; a different head needs a new phrase; nothing is consumed by
#   a refused attempt, so an identical retry works (GitHub itself refuses a
#   second merge and, through --match-head-commit, a moved head).
#
# Bash: `gh pr merge` (any spelling the shared walker resolves, bash -c, eval,
# env, chains) must carry --repo OWNER/REPO, a numeric PR, exactly one of
# --merge/--squash/--rebase and --match-head-commit <40 hex>, and none of
# --admin, --auto, -d/--delete-branch; the phrase must be in the session
# transcript (hook input `transcript_path`) as a turn the person typed. Also
# denied: `gh api` calls to merge endpoints and GraphQL merge mutations, `gh alias
# set|import` and invoking a gh alias that merges, running a script file that
# holds merge text, and merge text on the line that the gate cannot judge as a
# plain command. If the transcript is missing, unreadable or in a format the
# gate does not recognise, a merge is denied (the person can run it with `!`).
# Edit/Write/NotebookEdit (and plainly named shell writes) to a Claude Code
# transcript, `*.jsonl` under a `projects/` folder of ~/.claude* , are denied.
# A hook input with no `transcript_path` (omp's claude-hook-bridge) may instead carry `host_approvals`,
# [{"text","at"}] of phrases the person typed in that omp session, judged by the same rules. With a
# `transcript_path` key, even blank, the field is ignored. A merge is denied when the input repeats
# `host_approvals`, `transcript_path` or a key inside an approval, or when the field is too big or deep.
# Applies to the main session AND subagents. Deny only: never answers allow or ask.
#
# Register on PreToolUse with matcher `Bash` and again with `Edit|Write|NotebookEdit`
# (one script, so the approval and the gate cannot be registered apart).
# A payload that is not one JSON document to jq or python is denied when its text could concern a merge,
# and otherwise fails open. When jq or python3 is missing, or the checker
# cannot run or faults, it denies any command holding merge-related text (and any
# `gh pr` line holding a $ or a backtick) and allows the rest. A shell-side early
# exit skips python for a command with none of: merge, enqueue, alias, graphql,
# jsonl, gh, a shell or script word.
# A guard against honest mistakes and casual self-approval, not a barrier: see
# docs/context/hooks-overview.md for what it cannot see.
# Writes to the live omp gate files (anything in the ~/.omp/agent/extensions tree, new folders included,
# and the extensions link) are denied with their own
# message: the edit belongs in a worktree and goes live by merge and pull.
# The gate cannot be switched off by a tool call: writes to merge-gate.off and to
# this script and its checker under ~/.claude*/local-hooks are denied. Escape hatch: CLAUDE_MERGE_GATE=off, or touch
# ~/.claude/merge-gate.off (path overridable with CLAUDE_MERGE_GATE_OFF_FILE);
# the off-file expires after 12 hours (see _gate-common.sh). If _gate-common.sh is
# missing the gate stays ON.
set -uo pipefail
export PYTHONDONTWRITEBYTECODE=1
# Text goes to grep and jq through process substitution, never a pipe or here-string: under
# pipefail an early match can read as no match, and a here-string may need a temp file.
_gate_dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)"
oversize_words=""
if source "$_gate_dir/_gate-common.sh" 2>/dev/null; then gate_read; else payload="$(cat)"; fi
MG_OFF_FILE="${CLAUDE_MERGE_GATE_OFF_FILE:-$HOME/.claude/merge-gate.off}"
if source "$_gate_dir/_gate-common.sh" 2>/dev/null; then
  mg_off_state() { gate_off_file_state_for "$MG_OFF_FILE"; }
else
  mg_off_state() { echo none; }   # shared file unavailable: behave as gate ON
fi
[ "${CLAUDE_MERGE_GATE:-on}" = "off" ] && exit 0
off_state="$(mg_off_state)"
[ "$off_state" = "fresh" ] && exit 0
note=""
[ "$off_state" = "stale" ] && note="Note: the merge-gate.off escape hatch expired (older than 12 hours) and is being ignored; touch it again to re-enable."

emit_deny() {  # RULE WHY
  local tail="If JC explicitly asked for this exact action, he can run the command himself with ! at the prompt, or touch ~/.claude/merge-gate.off (valid 12 hours), or launch with CLAUDE_MERGE_GATE=off."
  # The omp gate files have a rule of their own: do not point at the merge gate's off-file.
  [ "$1" = omp-gate-files ] && tail="If JC explicitly asked for an in-place edit, he can make it himself with ! at the prompt or by hand."
  jq -n --arg r "merge-gate ($1): $2 $tail" --arg n "$note" '{
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: ($r + (if $n != "" then " " + $n else "" end))
    }
  }'
}

if [ -n "$oversize_words" ]; then
  if gate_has "$oversize_words" 'merge|enqueue|alias|graphql|jsonl|local-hooks|\.omp|_gate-common|_cmd_dirs|\bgh\b|\b(bash|sh|zsh|dash|ksh|source|eval)\b|\.(sh|bash|zsh|py|mjs|js|rb|pl)\b|\./'; then
    gate_oversize_deny merge-gate
  fi
  exit 0
fi

# Raw payload text that could concern a merge, for when the payload cannot be parsed (path fields are not
# the command). It needs neither jq, python nor _gate-common.sh.
raw_merge_text() {
  local raw; raw="$(printf '%s' "$payload" | sed -E 's/"(transcript_path|cwd|session_id)" *: *"[^"]*"//g')"   # path fields are not the command
  grep -qiE 'merge|enqueue|alias|graphql|jsonl|\.omp' < <(printf '%s' "$raw" 2>/dev/null) \
    || grep -qiE 'gh.{0,60}pr.*[$`]' < <(printf '%s' "$raw" 2>/dev/null)
}

# Without jq or python3 nothing can be parsed: deny merge-related text in the raw payload, allow the rest.
if ! command -v jq >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1; then
  if raw_merge_text; then
    printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"merge-gate (tools-missing): jq or python3 is missing, so this command cannot be judged and it holds merge-related text. Install them, or the person can run the command with ! at the prompt."}}'
  fi
  exit 0
fi
one_document() { jq -es 'length == 1' >/dev/null 2>&1 < <(printf '%s' "$payload" 2>/dev/null); }
if ! one_document; then
  # jq refuses a lone high surrogate escape (half an emoji) that python takes. When python reads the input as one
  # document, swap each for U+FFFD, leaving every other byte, and judge as usual.
  repaired="$(python3 -I -c '
import json, re, sys
s = sys.stdin.buffer.read().decode("utf-8", "surrogateescape")
json.loads(s)
keep = r"(\\\\|\\u[dD][89abAB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2})"
s = re.sub(keep + r"|\\u[dD][89abAB][0-9a-fA-F]{2}", lambda m: m.group(1) or "\\ufffd", s)
sys.stdout.buffer.write(s.encode("utf-8", "surrogateescape"))
' 2>/dev/null < <(printf '%s' "$payload" 2>/dev/null))" && payload="$repaired"
  # Neither can read it (cut off, too deep, or followed by more): deny what could be a merge.
  if ! one_document && raw_merge_text; then
    emit_deny "bad-payload" "the hook input cannot be parsed as one JSON document and holds merge-related text, so it cannot be judged."
    exit 0
  fi
fi
jq -e 'type == "object"' >/dev/null 2>&1 < <(printf '%s' "$payload" 2>/dev/null) || exit 0

tool="$(jq -r '.tool_name // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null)"
case "$tool" in
  Bash) command_str="$(jq -r '.tool_input.command // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null)"
        [ -n "$command_str" ] || exit 0
        # Shell-side early exit: none of these words, nothing to judge, no python started.
        grep -qiE 'merge|enqueue|alias|graphql|jsonl|local-hooks|\.omp|_gate-common|_cmd_dirs|_git-cmd-scan|_bash-write-check|\bgh\b|\b(bash|sh|zsh|dash|ksh|source|eval)\b|\.(sh|bash|zsh|py|mjs|js|rb|pl)\b|\./|(^|[;&|])[[:space:]]*\.[[:space:]]|>|\b(tee|touch|sed|perl|awk|cp|ln|install|rsync|mv|rm|truncate|dd)\b' < <(printf '%s' "$command_str" 2>/dev/null) \
          || grep -qiE '\.omp|omp/extensions' < <(jq -r '.cwd // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null) || exit 0  # cwd inside the omp gate files
        file_path="" ;;
  Edit|Write|NotebookEdit)
        command_str=""
        file_path="$(jq -r '.tool_input.file_path // .tool_input.notebook_path // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null)"
        [ -n "$file_path" ] || exit 0
        fp_all="$file_path
$(realpath -m -- "$file_path" 2>/dev/null)"  # the path as written and where it resolves (a symlink alias)
        grep -qiE 'jsonl|merge-gate|local-hooks|\.omp|omp/extensions' < <(printf '%s' "$fp_all" 2>/dev/null) \
          || grep -qiE '\.omp|omp/extensions' < <(jq -r '.cwd // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null) || exit 0 ;;  # a relative path resolves against cwd
  *) exit 0 ;;
esac

cwd="$(jq -r '.cwd // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null)"
session="$(jq -r '.session_id // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null)"
transcript="$(jq -r '.transcript_path // empty' < <(printf '%s' "$payload" 2>/dev/null) 2>/dev/null)"
hit="$(TOOL="$tool" CMD_STDIN=1 FILE_PATH="$file_path" SESSION_ID="$session" \
  TRANSCRIPT="$transcript" GATE_HOME="$HOME" \
  python3 "$_gate_dir/_merge-gate-check.py" 2>/dev/null < <(printf '%s\0%s\0%s' "$cwd" "$command_str" "$payload" 2>/dev/null))"
rc=$?
if [ "$rc" -ne 0 ]; then
  # The checker could not run at all (missing or broken file): fail closed on merge-looking text only.
  if grep -qiE 'merge|enqueue|alias|graphql|jsonl|\.omp|gh.{0,60}pr.*[$`]' < <(printf '%s' "$command_str" 2>/dev/null) || grep -qiE 'jsonl|merge-gate|\.omp|omp/extensions' < <(printf '%s' "$file_path" 2>/dev/null); then
    emit_deny "checker-failed" "the merge-gate checker could not run, so this command cannot be judged."
  fi
  exit 0
fi
[ -n "$hit" ] || exit 0
rule="${hit%%$'\t'*}"
why="${hit#*$'\t'}"
why="${why:0:4000}"   # jq takes it as an argument, which has a size limit
emit_deny "$rule" "$why"
exit 0
