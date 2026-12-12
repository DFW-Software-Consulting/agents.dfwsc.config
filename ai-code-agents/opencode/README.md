# OpenCode

## Install and launch

Run from the canonical checkout you intend to maintain:

```sh
./setup-agent-configs.sh opencode
opencode
```

Requires OpenCode V2, Python 3, Node.js/npm, and zsh for shell verification.
Setup never installs OpenCode or changes Claude credentials. It links everything
under `~/.config/opencode` to this checkout, including `AGENTS.md`, `cli.json`,
agents, commands, skills, safety plugins, Git helpers, DB tools, and the DFWSC
preflight. Existing customized regular files are refused, not overwritten.
Identical instruction/preference files can be migrated with a retained backup.
Use `SETUP_SKIP_NPM=1` to skip optional DB wrapper dependency installation.

The installer removes known old shell wrappers/toggles from `.zshrc`, keeping a
mode-600 backup. Unknown `opencode` wrappers require manual review. It removes
only recognized provider-launcher symlinks from `~/.local/bin`; custom binaries
are untouched. A new interactive shell then resolves plain `opencode` to the
installed binary. No provider-profile wrapper or implicit `--standalone` is used.

Config changes are watched; use `/reload` if necessary. Existing sessions may
retain their agent/model choice; new sessions default to **Build**. Built-in
**Plan** is still available for read-only planning. Build runs in delegation
mode (see below).

## Configuration source

`global.opencode.json` is the sole default/specialist model assignment source.
The existing specialist models are retained as static defaults, without profile
overlays. Build (the coordinator) and the root model use `claude-agent/sonnet`,
Plan uses `claude-agent/opus`; other assignments are in the global `agents` map.
The model-router plugin overrides the static model of routed subagents at
dispatch time (see "Delegation mode and model routing"). File-based specialists contain behavior and
permissions, not model assignments. Project configs contain only integrations.

`AGENTS.md` owns global workflow instructions and delegation announcements;
`cli.json` owns terminal preferences.

Four local plugins remain: `safety-guard`, `dfwsc-reviewer-route`,
`delegate-gate`, and `model-router`. Plugins load by directory discovery from
`~/.config/opencode/plugins` (the `plugins` array in the config stays empty).
Git/secret policies remain in the global config. The independent reviewer guard
reads its approved model from that same config and drops per-call overrides.
No visual plan-review plugin, commands, or skills are loaded. Built-in Plan is
unrelated to that removed integration. Other tools and shared executables are
not removed. OpenCode policy blocks that integration's skills from compatibility
directories too, so Claude/Codex copies cannot make it reappear here.

## Delegation mode and model routing

Build mirrors Claude Code's delegation mode: it coordinates and does not do the
work. Two plugins enforce it.

**delegate-gate** (`plugins/delegate-gate/`). In a primary session (no
`parentID`; subagent sessions are never blocked) it blocks `write`, `edit`,
`patch`, `apply_patch`, and shell commands that write files: output redirects to
real files, `tee`, `sed -i`, `perl -i`, `awk -i inplace`, also inside
`bash -c`/`eval` and inside `$(...)` and backticks. Read-only shell is allowed,
and so are `/dev/null` and similar, `~/.opencode/plan/`, `~/.opencode/memory/`,
and the OS temp directory (symlinks are resolved first, so a link under the temp
directory that points into a repo is not allowed). A write target that cannot be
resolved to a path (unknown variable, `$(mktemp)`, or a relative path after
`cd`/`pushd`) is treated as a write to a location that is not allowed. Relative
targets resolve against the shell tool call's own `workdir` (or `cwd`) field.
The plan directory matches the edit rule of the built-in `plan` agent in
`opencode debug agents` (`~/.opencode/plan/*`). A blocked call fails with a
message that tells the agent to delegate and names the off switch. If the session
lookup fails the session is treated as primary and the message says so. In
primary sessions only, one short system reminder is appended on every request.
Calls made inside Code Mode (`execute`) reach the same hook under their own tool
ids (`codemode: true`), so `execute` needs no separate rule (read from the
binary, not seen live).

**model-router** (`plugins/model-router/`, data in `routes.json`). On a `subagent`
call it sets `input.model` to the first family in `order` (ChatGPT `openai/*`,
then OpenCode Go `opencode-go/*`, then Claude `claude-agent/*`) that is not in
cooldown, using the agent's tier model (`fast`, `standard`, `deep`) or its
per-agent override. It leaves alone: `pinned` agents (`dfwsc-reviewer`,
`antipattern-sniffer`, `spec-reviewer`; `dfwsc-reviewer-route` still owns the
reviewer), a call that already sets `model`, and unknown agents. When every
family is in cooldown it uses the last family. The router is reactive: a
`session.retry` event whose error is a quota error (`provider.go-limit`,
`provider.chatgpt-limit`, or the ChatGPT or Claude limit message texts; a plain
429 or 5xx is not) marks that family exhausted until the reset time in the error
(`retryAfterMs` or "Resets at ...") or `cooldownMinutes` (60), and disables the
retry so the child fails fast (the quota signals are listed under Known gaps,
because only one was seen live). The parent re-dispatches once and the next
dispatch picks the next family. State is shared by all OpenCode processes in
`${XDG_STATE_HOME:-~/.local/state}/opencode/model-router-state.json`; it is
written atomically, and a missing or corrupt file counts as empty.

Static `agents.*.model` entries in `global.opencode.json` remain as the fallback
when the router is off. Keep every id in `routes.json` in the `opencode models`
catalog: the validator checks the fixture `test/fixtures/opencode-models.txt`
(refresh it with `opencode models | grep -E '^(openai|opencode-go|claude-agent)/'`),
and `OPENCODE_MODELS_LIVE=1 node tools/validate-v2-config.mjs` also checks the
installed catalog.

ChatGPT tier choice (ids present in the catalog; public price per million tokens
from the models.dev catalog used as the capability proxy, since the family names
rank luna < terra < sol < astra): fast `openai/gpt-6-luna` (0.1/0.5), standard
`openai/gpt-6.2-sol` (2/10, newest sol), deep `openai/gpt-6.3-astra` (8/40,
newest astra). The `-fast` and `-ultrafast` suffixes are service speeds and are
not used. OpenCode Go: `glm-5.3-flash` (fast), `qwen3.8-max` (standard, deep),
with `performance-engineer` keeping `minimax-m3`. Claude: haiku, sonnet, opus.

**Off switches** (each a regular file under 12 hours old; an older file is
ignored and the gate message says it expired):

- `~/.config/opencode/delegate-gate.off` or `OPENCODE_DELEGATE_GATE=off` disables the gate.
- `~/.config/opencode/model-router.off` or `OPENCODE_MODEL_ROUTER=off` disables
  routing (agents then use their configured models).

Touch them only when the owner asks. They honour `XDG_CONFIG_HOME`.

**Known gaps.**

- Routing is reactive only. No plugin can read ChatGPT, Go, or Claude usage, so
  the first call after a family runs out fails (fast) and the second succeeds on
  the next family. There is no in-flight failover.
- A new OpenCode session starts from the shared state file, so a family that ran
  out in another process is already skipped; an entry only expires by its reset
  time.
- The gate judges only the tools above and shell commands. Another tool that
  writes files (for example an MCP server tool) is not covered. Shell writes by
  interpreters (`python -c`, `node -e`), `cp`, `mv`, `rm`, `touch`, `mkdir`, and
  `git` are not treated as writes, as in the Claude gate.
- Only redirects, `tee`, `sed -i`, `perl -i` and `awk -i inplace` are read (also
  when run through `find -exec`, `xargs`, `timeout`, `stdbuf`, `sudo`, `env`,
  `nice`, `nohup`, `time` or `command`). `dd of=`, `install`, `git apply` and
  the other commands listed above are not.
- The shell scan is a best-effort guard against accidental direct work by the
  coordinator, not a security boundary. It is a tokenizer, not a full shell
  parser.
- Variable tracking is not reset by `for`, `read`, `mapfile` or `unset`, so a
  variable set earlier is still treated as known afterwards.
- Command substitution inside an unquoted heredoc body is not scanned.
- A heredoc nested inside `$(...)` whose body has an unbalanced `)` can be
  over-blocked (seen with commit messages).
- BSD-style `sed -i ''` is over-blocked (the empty string is read as the script).
- A shell tool call with no command text is allowed.
- A write whose target cannot be resolved, or that follows `cd`/`pushd` with a
  relative path, is blocked even when the real location would be allowed; the
  message says to use an absolute path or delegate.
- Quota detection: only `provider.go-limit` (status 429) was observed live. The
  ChatGPT and Claude type names (`provider.chatgpt-limit`,
  `provider.chatgpt-workspace-limit`) and the message patterns (ChatGPT usage
  limit, `subscription_sharing_usage_limit_exceeded`, Claude Code subscription
  limit, "Resets at ...", `retryAfterMs`) come from strings in the OpenCode
  binary and are unverified. The `decision` shape `{retry:false}` comes from the
  official plugin docs page (opencode.ai/docs/build/plugins/server/), not from
  an observed run. The `retry` hook was not run in a live session (no model run
  was allowed).
- Two processes that mark a family exhausted at the same moment can overwrite
  each other's entry in the state file (a lost update; the write itself is
  atomic). The router imports the off-switch helper from the gate's folder. A
  non-string `input.model` is ignored by the router.
- Stale ids elsewhere in `global.opencode.json` (static fallbacks) are not
  changed by this work: `opencode-go/glm-5.2` (`codebase-analyzer`,
  `mobile-developer`) and `opencode-go/kimi-k2.7-code` (`deployment-engineer`)
  are not in the current catalog.
- The `context` hook did run live: the delegation reminder was present in the
  system parts of primary sessions and absent for subagent sessions. But with
  the coordinator on the `claude-agent` provider the model did not acknowledge
  it. Treat the reminder as unconfirmed on that
  provider; the tool-level block and `AGENTS.md` carry the rule.
- The temp-directory exemption follows `TMPDIR`. Where `TMPDIR` points inside
  the home directory (for example `~/.cache/tmp`), everything under it stays
  writable for the primary session.

## DFWSC project gates

Before implementation/verification, review, or shipping, Build runs (directly or
through `check`):

```sh
node ~/.config/opencode/tools/dfwsc-workflow-state.mjs --cwd "<repo>" --operation deliver
```

Use `review` or `ship` for those operations. The preflight writes nothing;
it may execute a trusted preinstalled stack CLI's `doctor`. `generic` follows
normal project rules; `dfwsc` uses project DFWSC skills; `blocked` stops the
operation without generic fallback. The CLI is never installed automatically.

Keep the project-installed, read-only `dfwsc-reviewer`, primary-owned independent
review, and the two-fix-round limit. The global reviewer entry is an inert,
deny-all placeholder outside DFWSC projects. The approved route remains
`claude-agent/sonnet`, without fallback. For shipping, require a clean committed
non-default branch and a current `dfwsc-stack verify` stamp; passing checks alone
are not the stamp. See `AGENTS.md` for the complete role/gate contract.

## Machine-local credentials and helpers

Keep credentials outside Git. Provider login uses `/connect`; Claude Agent uses
the existing `~/.claude-personal` login via `providers.claude-agent.settings.configDir`.
This does not change the normal Claude account or either account's files.

The OpenCode server needs the configured environment variables:

- `OPENAI_API_KEY` when using API-key auth rather than a connected account.
- `GITHUB_TOKEN` (the local GitHub helper may also use `gh` auth).
- `NEXTCLOUD_URL`, `NEXTCLOUD_USER`, `NEXTCLOUD_PASSWORD`.
- `COOLIFY_URL`, `COOLIFY_TOKEN`.
- `SUPABASE_MCP_PROJECT_REF`, `SUPABASE_ACCESS_TOKEN`.
- `BRAIN_MCP_URL` for the remote Brain endpoint.
- Stripe's existing machine-local helper sources `~/.secrets`.

The ignored local `.env` and shell credential sources are not installed or
rewritten by setup. Export required variables securely to the server environment;
never print secret values during diagnostics.

MCP helpers require `npx`, `uvx` (Nextcloud), `bun` (local Brain), and the
machine-local `~/.config/opencode/github-mcp.sh` and
`~/.config/opencode/tools/brain-mcp.ts`. They are not copied into this repository;
provision/review them separately. Playwright needs its browser dependencies.
The retained DB wrapper needs `better-sqlite3`, `pg`, `mysql2`, and `mssql`.

Check `opencode mcp list` separately from config validation. For OAuth servers
awaiting authentication, open `/mcps`, choose the server, and sign in.
An unset variable, missing helper, or disconnected OAuth server is a machine
integration issue, not a reason to bypass review/verification gates.

## Verification

```sh
node ai-code-agents/opencode/tools/validate-v2-config.mjs
bash tests/run-setup-agent-configs-tests.sh
python3 -m unittest discover -s tests -p '*test.py'
node --test ai-code-agents/opencode/test/*.test.mjs
opencode debug agents
opencode mcp list
```

`opencode plugin list` does not show directory plugins, so it is not a load
check. To check that `delegate-gate` and `model-router` load, link `plugins/`
as `.opencode/plugins` in a scratch project, run `opencode debug config` there
(no model call), and look for a `loading plugin` line per directory in the
engine log (`opencode debug paths` prints the log directory).

Workflow tests use disposable repositories and a scripted model endpoint, never
real provider calls or remote pushes. Full integration needs a sibling
`dfwsc-stack` checkout (or `DFWSC_STACK_DIR`) and the installed OpenCode binary;
unavailable prerequisites are reported as skips, not passes.
