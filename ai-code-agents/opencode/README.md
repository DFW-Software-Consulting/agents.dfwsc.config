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
**Plan** is still available for read-only planning. There is no custom Working
or coordination mode.

## Configuration source

`global.opencode.json` is the sole default/specialist model assignment source.
The existing specialist models are retained, without profile overlays. Build uses
`openai/gpt-5.6-sol#medium`, Plan uses `claude-agent/opus`; other assignments
are in the global `agents` map. File-based specialists contain behavior and
permissions, not model assignments. Project configs contain only integrations.

Work directly in Build; invoke specialists when useful, requested, or required
by project instructions. `AGENTS.md` owns global workflow instructions and
delegation announcements; `cli.json` owns terminal preferences.

Only `safety-guard` and `dfwsc-reviewer-route` remain as local plugins.
Git/secret policies remain in the global config. The independent reviewer guard
reads its approved model from that same config and drops per-call overrides.
No visual plan-review plugin, commands, or skills are loaded. Built-in Plan is
unrelated to that removed integration. Other tools and shared executables are
not removed. OpenCode policy blocks that integration's skills from compatibility
directories too, so Claude/Codex copies cannot make it reappear here.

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
opencode plugin list
opencode mcp list
```

Workflow tests use disposable repositories and a scripted model endpoint, never
real provider calls or remote pushes. Full integration needs a sibling
`dfwsc-stack` checkout (or `DFWSC_STACK_DIR`) and the installed OpenCode binary;
unavailable prerequisites are reported as skips, not passes.
