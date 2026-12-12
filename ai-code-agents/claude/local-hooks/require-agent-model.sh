#!/usr/bin/env bash
# PreToolUse gate on Agent/Task: every subagent call must pass an explicit
# `model` so the orchestrator picks one per call, and any model other than
# haiku (alias or a full ID containing "haiku", any case) needs a one-line
# reason in the prompt: a line starting `Model reason:` (case-insensitive;
# leading whitespace, a list marker or Markdown bold tolerated) followed by a
# real reason of at least 4 words. The aim is to push simple work down to haiku.
# LIMITS: this is a literal check. It cannot judge whether the reason is good,
# only that one was written: empty, under 4 words, a placeholder (`<why>`,
# TODO, n/a, "suggested model") or a reason that only repeats the model name is
# refused. A line inside a fenced code block (``` or ~~~) does not count; an
# unclosed fence hides everything after it. Forks ignore model, so they are
# exempt. Fails open (allow) if jq is missing or the input can't be parsed.
# Escape hatch: same as delegate-gate.sh (see _gate-common.sh: off-file expires
# after 12h, or CLAUDE_DELEGATE_GATE=off).
set -uo pipefail
payload="$(cat)"

_gate_dir="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" 2>/dev/null && pwd)"
if ! source "$_gate_dir/_gate-common.sh" 2>/dev/null; then
  # Shared file unavailable: behave as gate ON.
  gate_is_off() { return 1; }
  gate_expired_note() { :; }
fi
gate_is_off && exit 0
command -v jq >/dev/null 2>&1 || exit 0

jq -e . >/dev/null 2>&1 <<<"$payload" || exit 0

subagent="$(jq -r '.tool_input.subagent_type // empty' <<<"$payload" 2>/dev/null)" || exit 0
[ "$subagent" = "fork" ] && exit 0

model="$(jq -r '.tool_input.model // empty | strings' <<<"$payload" 2>/dev/null)" || exit 0

# reason_ok MODEL TEXT: succeed when TEXT is a plausible reason (see LIMITS).
reason_ok() {
  local m="$1" t="$2" w rest=0 n=0 first=1 words
  t="${t%"${t##*[![:space:]]}"}"; t="${t#"${t%%[![:space:]]*}"}"
  t="${t#\*\*}"; t="${t#__}"; t="${t%\*\*}"; t="${t%__}"
  [[ "$t" == *"<"*">"* ]] && return 1
  read -ra words <<<"$t"   # split without pathname expansion
  for w in "${words[@]}"; do
    w="${w//[^[:alnum:]\/]/}"; w="${w,,}"
    [ -n "$w" ] || continue
    n=$((n + 1))
    if [ "$first" = 1 ]; then
      first=0
      case "$w" in todo|tbd|na|n/a|none|placeholder|fixme) return 1 ;; esac
    fi
    case "$w" in
      "$m"|sonnet|opus|haiku|inherit|model|suggested|default|the|for|this|agent|a|is|why|reason) ;;
      *) rest=$((rest + 1)) ;;
    esac
  done
  [ "$n" -ge 4 ] && [ "$rest" -ge 1 ]
}

# has_reason MODEL PROMPT: a valid `Model reason:` line outside fenced blocks.
has_reason() {
  local m="$1" line in_fence=0 re
  re='^[[:space:]]*([-*+]|[0-9]+[.)])?[[:space:]]*(\*\*|__)?model[[:space:]]+reason(\*\*|__)?[[:space:]]*:(.*)$'
  local lc
  while IFS= read -r line || [ -n "$line" ]; do
    if [[ "$line" =~ ^[[:space:]]*(\`\`\`|~~~) ]]; then in_fence=$((1 - in_fence)); continue; fi
    [ "$in_fence" = 1 ] && continue
    lc="${line,,}"
    if [[ "$lc" =~ $re ]]; then
      # Take the text from the original line, after the first colon.
      reason_ok "$m" "${line#*:}" && return 0
    fi
  done <<<"$2"
  return 1
}

mlc="${model,,}"
if [ -n "$model" ]; then
  [[ "$mlc" == *haiku* ]] && exit 0
  prompt="$(jq -r '.tool_input.prompt // empty | strings' <<<"$payload" 2>/dev/null)" || exit 0
  has_reason "$mlc" "$prompt" && exit 0
fi

note="$(gate_expired_note)"
example='Model reason: multi-file change with a race to debug, haiku would likely miss it'
if [ -z "$model" ]; then
  msg="Set \`model\` on every Agent call: pick the smallest model that will get it right. Prefer haiku; it needs no reason. For any other model also add a line to the prompt starting \`Model reason:\` followed by why haiku would not do, for example \`$example\`. Lookups, searches, running checks and mechanical edits belong on haiku."
else
  msg="Model \`$model\` needs a one-line reason in the prompt. Add a line starting \`Model reason:\` (at least 4 words, not a placeholder, not inside a code block), for example \`$example\`. Lookups, searches, running checks and mechanical edits belong on haiku; use haiku and no reason is needed."
  case "$mlc" in
    *opus*|*fable*) msg="$msg Use opus or larger only for architecture or a hard problem sonnet already failed on." ;;
  esac
fi
jq -n --arg msg "$msg" --arg note "$note" '{
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "deny",
    permissionDecisionReason: ($msg + (if $note != "" then " " + $note else "" end))
  }
}'
exit 0
