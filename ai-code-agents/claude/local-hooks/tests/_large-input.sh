# Sourced by the gate suites: a gate must give the same answer for a long command as for a short one.
# Uses the suite's pass and fail counters. Payloads go through files, never through arguments.
# large_gate NAME allow|deny GATE BASE_PAYLOAD TEXT
#   TEXT is put at the start, middle and end of a long run of comment lines, three runs each.
large_filler() {  # LINES
  local line; line="# $(printf 'x%.0s' {1..98})"
  local i block=""
  for ((i = 0; i < 100; i++)); do block+="$line"$'\n'; done
  for ((i = 0; i < $1; i += 100)); do printf '%s' "$block"; done
}

large_payload() {  # start|middle|end TEXT BASE_PAYLOAD
  { case "$1" in
      start) printf '%s\n' "$2"; large_filler 4000 ;;
      middle) large_filler 2000; printf '%s\n' "$2"; large_filler 2000 ;;
      end) large_filler 4000; printf '%s\n' "$2" ;;
    esac
  } | jq -Rsc --argjson base "$3" '. as $c | $base | .tool_input.command = $c'
}

large_gate() {
  local name="$1" expect="$2" gate_cmd="$3" base="$4" text="$5" pos i out got wrong file
  file="$(mktemp)"
  for pos in start middle end; do
    large_payload "$pos" "$text" "$base" >"$file"
    wrong=""
    for i in 1 2 3; do
      out="$($gate_cmd <"$file" 2>&1)"
      if [ -z "$out" ]; then got=allow
      elif [[ "$out" == *'"permissionDecision"'*'"deny"'* ]]; then got=deny
      else got="other: ${out:0:300}"; fi
      [ "$got" = "$expect" ] || wrong="$got"
    done
    if [ -z "$wrong" ]; then pass=$((pass + 1)); echo "ok   - $name (text at the $pos)"
    else fail=$((fail + 1)); echo "FAIL - $name (text at the $pos): expected $expect, got $wrong"; fi
  done
  rm -f "$file"
}

# A gate run that cannot write any file, as when the temp directory is full.
without_temp_files() { ( trap '' XFSZ; ulimit -f 0; exec bash "$1" ); }
