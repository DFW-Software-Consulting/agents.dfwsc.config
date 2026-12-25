---
disable-model-invocation: true
allowed-tools: Bash(~/.claude/bin/usage-pause:*)
description: Turn the 5-hour usage pause on or off for this account, or show its status.
argument-hint: "[on|off|status] [work|personal]"
---

# Usage pause

Run this one Bash command yourself, exactly as written, with nothing chained or appended (the pause hook lets only the plain command through):

`~/.claude/bin/usage-pause $ARGUMENTS`

Reply with its output only. If the command fails or the script is missing, say so and show the error.
