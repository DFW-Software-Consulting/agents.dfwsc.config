# Sourced by the gate suites: a gate that cannot judge a call, or runs out of time, denies what
# could concern it and allows the rest. Uses the suite's pass and fail counters.
# judge_case NAME allow|deny COMMAND... : runs COMMAND with the payload file on stdin.
judge_case() {
  local name="$1" expect="$2" file="$3" out got
  shift 3
  out="$("$@" <"$file" 2>/dev/null)"
  if [ -z "$out" ]; then got=allow
  elif jq -e '.hookSpecificOutput.permissionDecision == "deny"' <<<"$out" >/dev/null 2>&1; then got=deny
  else got="other: ${out:0:300}"; fi
  if [ "$got" = "$expect" ]; then pass=$((pass + 1)); echo "ok   - $name"
  else fail=$((fail + 1)); echo "FAIL - $name (expected $expect, got $got)"; fi
}

# cannot_judge_cases HOOKS_DIR GATE CHECKER CWD GUARDED UNRELATED NORMALLY_ALLOWED
#   GUARDED and UNRELATED are command lines; UNRELATED still passes the gate's word prefilter.
#   NORMALLY_ALLOWED is one the gate judges and allows when it has the time.
cannot_judge_cases() {
  local hooks="$1" gate="$2" checker="$3" cwd="$4" guarded="$5" unrelated="$6" allowed="$7" dir tool f label
  dir="$(mktemp -d)"
  jq -n --arg c "$guarded" --arg d "$cwd" '{tool_name:"Bash",cwd:$d,tool_input:{command:$c}}' >"$dir/guarded"
  jq -n --arg c "$unrelated" --arg d "$cwd" '{tool_name:"Bash",cwd:$d,tool_input:{command:$c}}' >"$dir/unrelated"
  jq -n --arg d "$cwd" '{tool_name:"Bash",cwd:$d,tool_input:{command:"ls -la"}}' >"$dir/ls"
  jq -n --arg c "$allowed" --arg d "$cwd" '{tool_name:"Bash",cwd:$d,tool_input:{command:$c}}' >"$dir/allowed"
  head -c -8 "$dir/guarded" >"$dir/truncated"
  printf '{not json' >"$dir/junk"
  for tool in jq python3; do
    mkdir "$dir/no-$tool"
    for f in /usr/local/bin/* /usr/bin/* /bin/*; do
      [ -e "$dir/no-$tool/${f##*/}" ] || ln -s "$f" "$dir/no-$tool/${f##*/}"
    done
    rm -f "$dir/no-$tool/$tool"
  done
  mkdir "$dir/broken"
  cp "$hooks"/*.sh "$hooks"/*.py "$dir/broken/"
  printf 'raise SystemExit(3)\n' >"$dir/broken/$checker"
  for tool in jq python3; do
    label="$gate: $tool missing"
    judge_case "$label, guarded command denied" deny "$dir/guarded" env PATH="$dir/no-$tool" bash "$hooks/$gate"
    judge_case "$label, unrelated command allowed" allow "$dir/unrelated" env PATH="$dir/no-$tool" bash "$hooks/$gate"
    judge_case "$label, ordinary command allowed" allow "$dir/ls" env PATH="$dir/no-$tool" bash "$hooks/$gate"
  done
  judge_case "$gate: checker fails, guarded command denied" deny "$dir/guarded" bash "$dir/broken/$gate"
  judge_case "$gate: checker fails, ordinary command allowed" allow "$dir/ls" bash "$dir/broken/$gate"
  judge_case "$gate: cut-off payload holding a guarded command denied" deny "$dir/truncated" bash "$hooks/$gate"
  judge_case "$gate: unreadable payload without one allowed" allow "$dir/junk" bash "$hooks/$gate"
  judge_case "$gate: with time to spare, allowed" allow "$dir/allowed" bash "$hooks/$gate"
  judge_case "$gate: out of time, the same command denied" deny "$dir/allowed" env CLAUDE_GATE_DEADLINE=0.000001 bash "$hooks/$gate"
  judge_case "$gate: out of time, ordinary command allowed" allow "$dir/ls" env CLAUDE_GATE_DEADLINE=0.000001 bash "$hooks/$gate"
  rm -rf "$dir"
}

# timed_gate NAME allow|deny GATE_SCRIPT CWD PREFIX WORD SUFFIX
#   One line of about 2 MB: PREFIX, then WORD repeated, then SUFFIX. The gate must answer in
#   under 8 s, inside the 10 s the omp bridge gives a hook.
timed_gate() {
  local name="$1" expect="$2" gate="$3" cwd="$4" file took
  file="$(mktemp)"
  python3 -I -c 'import json, sys
cwd, prefix, word, suffix = sys.argv[1:5]
command = prefix + word * (2_000_000 // len(word)) + suffix
print(json.dumps({"tool_name": "Bash", "cwd": cwd, "tool_input": {"command": command}}))' \
    "$cwd" "$5" "$6" "$7" >"$file"
  took=$SECONDS
  judge_case "$name" "$expect" "$file" timeout 30 bash "$gate"
  took=$((SECONDS - took))
  if [ "$took" -lt 8 ]; then pass=$((pass + 1)); echo "ok   - $name, inside the time limit (${took}s)"
  else fail=$((fail + 1)); echo "FAIL - $name took ${took}s"; fi
  rm -f "$file"
}

# oversize_cases NAME GATE CWD GUARDED_TAIL OFF_ASSIGNMENT
#   A command far above what can be judged in time is denied at once when it could concern the
#   gate, with advice to use a file; one that could not, and large file content, are not.
oversize_cases() {
  local name="$1" gate="$2" cwd="$3" tail="$4" off="$5" dir took
  dir="$(mktemp -d)"
  python3 -I -c 'import json, sys
out, cwd, tail = sys.argv[1:4]
def put(name, tool, key, value):
    given = {key: value}
    if tool == "Write":
        given["file_path"] = f"{out}/notes.txt"
    with open(f"{out}/{name}", "w") as f:
        json.dump({"tool_name": tool, "cwd": cwd, "tool_input": given}, f)
put("guarded", "Bash", "command", "x " * 4_000_000 + "\n" + tail)
put("plain", "Bash", "command", "ls " + "x " * 4_000_000)
put("content", "Write", "content", (tail + "\n") * (8_000_000 // len(tail)))' "$dir" "$cwd" "$tail"
  took=$SECONDS
  judge_case "$name: oversized guarded command denied" deny "$dir/guarded" timeout 30 bash "$gate"
  took=$((SECONDS - took))
  if [ "$took" -lt 5 ]; then pass=$((pass + 1)); echo "ok   - $name: and at once (${took}s)"
  else fail=$((fail + 1)); echo "FAIL - $name: the oversize denial took ${took}s"; fi
  if jq -e '.hookSpecificOutput.permissionDecisionReason | test("too large to check.*in a file")' >/dev/null 2>&1 < <(timeout 30 bash "$gate" <"$dir/guarded"); then
    pass=$((pass + 1)); echo "ok   - $name: the reason says to use a file"
  else fail=$((fail + 1)); echo "FAIL - $name: the reason does not say to use a file"; fi
  judge_case "$name: oversized unrelated command allowed" allow "$dir/plain" timeout 30 bash "$gate"
  judge_case "$name: large file content allowed" allow "$dir/content" timeout 30 bash "$gate"
  judge_case "$name: switched off, oversized command allowed" allow "$dir/guarded" env "$off" timeout 30 bash "$gate"
  rm -rf "$dir"
}
