"""Which words the gates look for are in an oversized command payload (stdin). One pass over
the text in C-level searches, so the answer does not take longer than the gate has; the payload
is never held by the shell. Each gate applies its own test to the words printed, one a line."""
import re
import sys

# Each starts with literal text where it can: that keeps a search over many megabytes fast.
WORDS = [rb"%s(?!\w)(?<!\w%s)" % (w, w) for w in (
    b"git", b"gh", b"push", b"commit", b"tag", b"pr", b"issue", b"create", b"edit", b"comment", b"review",
    b"checkout", b"switch", b"restore", b"stash", b"merge", b"rebase", b"reset", b"cherry-pick", b"revert",
    b"am", b"apply", b"clean", b"add", b"rm", b"mv",
    b"bash", b"sh", b"zsh", b"dash", b"ksh", b"source", b"eval", b"tee", b"sed", b"perl", b"awk", b"gawk")]
WORDS += [rb"--no-verify", rb"hookspath", rb"husky", rb"skip=", rb"merge", rb"enqueue", rb"alias",
          rb"graphql", rb"jsonl", rb"local-hooks", rb"\.omp", rb"_gate-common", rb"_cmd_dirs",
          rb"\.(?:sh|bash|zsh|py|mjs|js|rb|pl)\b", rb"\./", rb">",
          # what delegate-gate takes for a test, lint, typecheck or build
          rb"(?:npm|pnpm|yarn|bun) +(?:t|tst)\b", rb"cargo\b", rb"test", rb"build", rb"lint", rb"check",
          rb"e2e", rb"vitest", rb"jest", rb"cypress", rb"tsc\b", rb"eslint", rb"biome", rb"prettier",
          rb"mypy", rb"ruff", rb"clippy", rb"vet\b", rb"dbt\b", rb"run-checks", rb"run-tests"]
PATH_FIELDS = re.compile(rb'"(?:transcript_path|cwd|session_id|scratchpad_dir|tool_name)" *: *"[^"\\]*"')


def main():
    data = sys.stdin.buffer.read()
    # the fields that are not the command are short and sit before or after it
    head, mid, tail = data[:65536], data[65536:-65536], data[65536:][-65536:]
    # inside the command string a quote is escaped, so this is only ever the real key
    subagent = re.search(rb'"agent_id" *: *"', data) is not None
    data = PATH_FIELDS.sub(b"", head) + mid + PATH_FIELDS.sub(b"", tail)
    data = data.replace(b"\\n", b" ").replace(b"\\t", b" ").replace(b"\\r", b" ").lower()
    found = []
    for rx in WORDS:
        m = re.search(rx, data)
        if m:
            found.append(m.group(0))
    if subagent:
        found.append(b"agent_id")
    sys.stdout.buffer.write(b"\n".join([b"oversized"] + found) + b"\n")


if __name__ == "__main__":
    main()
