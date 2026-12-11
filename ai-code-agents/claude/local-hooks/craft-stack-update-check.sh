#!/usr/bin/env bash
# SessionStart hook. Tells the person when the Craft Stack installed in the project
# ($CLAUDE_PROJECT_DIR/.craft/install-manifest.json) differs from the local Craft Stack
# checkout. Notify only: it runs `craft-stack update --dry-run --json` and never writes.
# Source checkout: CRAFT_STACK_SRC (default ~/craftDigital/craft-stack).
# Auto-pull first: when that checkout is a git repo on branch main with no tracked changes, it runs
# `fetch origin main` and `merge --ff-only origin/main` (never reset, rebase, stash or force),
# non-interactive. Only the network fetch is bounded (`timeout -k 1 3`, at most 4 seconds); the local
# merge is never killed (a killed checkout can leave modified files and a stale index.lock) and lock
# files are never deleted. Bounded worst case with the default check timeout: about 10 seconds (4 fetch + 6 check);
# CRAFT_UPDATE_CHECK_TIMEOUT adds up to 25 more (5 default -> 30 max, plus its 1 second grace). That bound
# excludes the local git work (rev-parse, status, merge, rev-list), which has no timeout by design: it is
# normally milliseconds, but a very slow disk or a huge diff can stretch it. A fetch killed at the timeout can
# leave a stale ref lock (e.g. refs/remotes/origin/main.lock); later fetches then fail, so the pull is skipped
# silently until someone removes that lock by hand. When HEAD moved it says so and asks for /reload-plugins
# (the plugin loads in place from the checkout). Every skip or failure (offline, timeout, dirty, other
# branch, diverged, locked, missing) is silent. Off switch: a regular file ~/.claude/craft-stack-auto-pull.off
# less than 12 hours old (CRAFT_STACK_AUTO_PULL_OFF_FILE overrides the path); touch it again to renew.
# The dry-run check below makes no network call.
# Silent for: no manifest, manifest mode "activation", missing source CLI, missing node,
# 0 changes, a timeout (CRAFT_UPDATE_CHECK_TIMEOUT, 1..30 seconds, default 5), unparseable output.
# Versions stay equal across commits, so the check counts changes, not versions.
# Output: additionalContext for the model plus systemMessage for the person.
# Fails open: always exits 0 and never blocks the session. The update check has no off switch;
# leave the hook unregistered to disable it.
set -uo pipefail
payload="$(cat 2>/dev/null)" || exit 0
command -v jq >/dev/null 2>&1 || exit 0
command -v node >/dev/null 2>&1 || exit 0
# GNU timeout, or gtimeout (coreutils on macOS); with neither, stay silent and skip everything.
tmo=timeout
command -v timeout >/dev/null 2>&1 || tmo=gtimeout
command -v "$tmo" >/dev/null 2>&1 || exit 0
jq -e 'type == "object" and .hook_event_name == "SessionStart"' >/dev/null 2>&1 <<<"$payload" || exit 0

pull_msg=""; msg=""
emit() {
  local m="${pull_msg}${pull_msg:+${msg:+ }}${msg}"
  [ -n "$m" ] || return 0
  jq -n --arg c "$m" '{systemMessage:$c,hookSpecificOutput:{hookEventName:"SessionStart",additionalContext:$c}}' 2>/dev/null
}
trap emit EXIT

src="${CRAFT_STACK_SRC:-$HOME/craftDigital/craft-stack}"
off="${CRAFT_STACK_AUTO_PULL_OFF_FILE:-$HOME/.claude/craft-stack-auto-pull.off}"
off_fresh=0
if [ -f "$off" ]; then
  om="$(stat -L -c %Y "$off" 2>/dev/null || stat -L -f %m "$off" 2>/dev/null)" && oa=$(( $(date +%s) - om )) && [ "$oa" -ge 0 ] && [ "$oa" -lt 43200 ] && off_fresh=1
fi
if [ "$off_fresh" -eq 0 ] && command -v git >/dev/null 2>&1 && [ -d "$src/.git" ] \
   && [ "$(git -C "$src" rev-parse --abbrev-ref HEAD 2>/dev/null)" = "main" ] \
   && [ -z "$(git -C "$src" status --porcelain --untracked-files=no 2>/dev/null)" ]; then
  old="$(git -C "$src" rev-parse HEAD 2>/dev/null)"
  if [ -n "$old" ] && GIT_TERMINAL_PROMPT=0 "$tmo" -k 1 3 git -C "$src" fetch --quiet origin main </dev/null >/dev/null 2>&1; then
    GIT_TERMINAL_PROMPT=0 git -C "$src" merge --ff-only --quiet origin/main </dev/null >/dev/null 2>&1
    new="$(git -C "$src" rev-parse HEAD 2>/dev/null)"
    if [ -n "$new" ] && [ "$new" != "$old" ]; then
      cnt="$(git -C "$src" rev-list --count "$old..$new" 2>/dev/null)"
      pull_msg="Craft Stack updated (${old:0:7}..${new:0:7}, ${cnt:-?} commits). Run /reload-plugins to load the new version."
    fi
  fi
fi

proj="${CLAUDE_PROJECT_DIR:-}"
[ -n "$proj" ] || proj="$(jq -r '.cwd // empty' <<<"$payload" 2>/dev/null)" || exit 0
[ -n "$proj" ] && [ -d "$proj" ] || exit 0
manifest="$proj/.craft/install-manifest.json"
[ -f "$manifest" ] || exit 0
[ "$(jq -r '.mode // empty' "$manifest" 2>/dev/null)" != "activation" ] || exit 0

cli="$src/bin/craft-stack.mjs"
[ -f "$cli" ] || exit 0

secs="${CRAFT_UPDATE_CHECK_TIMEOUT:-5}"
if ! [[ "$secs" =~ ^[1-9][0-9]?$ ]] || [ "$secs" -gt 30 ]; then secs=5; fi
rc=0
res="$(cd "$proj" 2>/dev/null && "$tmo" -k 1 "$secs" node "$cli" update --dry-run --json 2>/dev/null </dev/null)" || rc=$?
case "$rc" in 124|137) exit 0 ;; esac
jq -e 'type == "object"' >/dev/null 2>&1 <<<"$res" || exit 0

if [ "$(jq -r '.ok' <<<"$res" 2>/dev/null)" = "false" ] || [ "$(jq -r '(.conflicts // []) | length' <<<"$res" 2>/dev/null)" -gt 0 ] 2>/dev/null; then
  why="$(jq -r '(.conflicts // [])[0] as $c | ($c | if type == "object" then (.message // .path // tostring) else tostring end) // empty | if . == "null" then empty else . end' <<<"$res" 2>/dev/null)"
  [ -n "$why" ] || why="$(jq -r '.error // .message // empty' <<<"$res" 2>/dev/null)"
  [ -n "$why" ] || why="no detail given"
  msg="Craft Stack update for this project would be refused: ${why:0:300}"
else
  n="$(jq -r '(.changes // []) | length' <<<"$res" 2>/dev/null)" || exit 0
  case "$n" in ''|*[!0-9]*) exit 0 ;; esac
  [ "$n" -gt 0 ] || exit 0
  where="$src"
  if command -v git >/dev/null 2>&1; then
    br="$(git -C "$src" rev-parse --abbrev-ref HEAD 2>/dev/null)" && sha="$(git -C "$src" rev-parse --short HEAD 2>/dev/null)" && [ -n "$br" ] && [ -n "$sha" ] && where="$src ($br@$sha)"
  fi
  printf -v apply 'node %q update' "$cli"
  msg="Craft Stack update available for this project: $n file(s) differ from $where. To apply it, from a worktree: $apply"
fi

exit 0
