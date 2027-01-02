# omp (oh-my-pi)

Config for the `omp` coding agent. omp reads its user config from `~/.omp/agent/`
and never reads `~/.claude`, `~/.codex` or `~/.config/opencode`, so setup links the
shared rules, skills and commands into its own folder and seeds its MCP config
separately.

## Install and set up

Install omp separately (it lands in `~/.local/bin/omp`), then from the checkout you
maintain:

```sh
./setup-agent-configs.sh omp
```

Setup configures only the default agent directory, `~/.omp/agent`. In omp v19.6.0 (`docs/extension-loading.md`), `omp --profile <name>` loads extensions from `~/.omp/profiles/<name>/agent/extensions`, and `PI_CODING_AGENT_DIR` moves the agent directory only for the default profile. A named profile or relocated agent directory therefore needs its own copy of this setup; the hook bridge resolves its managed `dfwsc-hooks` folder from that agent directory, without colliding with OMP's native `hooks` discovery.

The target is not part of `all`. Existing customized `AGENTS.md`, `RULES.md` and `APPEND_SYSTEM.md` files are refused, not overwritten; move them aside and rerun.

### Opt-in Codex standby runtime (this checkout only)

From the repository root, provision the pinned source runtime once, then launch it with:

```sh
ai-code-agents/omp/runtime/bootstrap.sh
ai-code-agents/omp/runtime/omp-codex-standby
```

The launcher uses OMP **19.8.14** from `runtime/`, overlays this checkout's
`codex-guard`, `codex-standby`, `codex-usage-switch` and `session-slots` over the
ordinary agent directory, and keeps every other config file and extension visible.
Each affected extension is passed explicitly and loader realpath de-duplication
registers it once. It does not edit the ordinary `~/.omp/agent` tree or persist
standby state; the temporary overlay is removed when the process exits.

This is an opt-in launcher: ordinary `omp` remains unchanged. It requires npm
(and Bun >=1.4.4, installed by the bootstrap dependency lock) and network access
for the initial `npm pack`/dependency install. Use `--help` or append normal OMP
arguments after the launcher. The wrapper currently targets the default
`PI_CODING_AGENT_DIR`/`~/.omp/agent`; named OMP profiles need their own agent
directory selected with `PI_CODING_AGENT_DIR`.

## What gets linked into `~/.omp/agent/`

| Target | Source | Notes |
|--------|--------|-------|
| `AGENTS.md` | `omp/AGENTS.md` | omp's own rules for the main session. Its only `@` import is `~/.claude/omp/private-main.md` (see Private rules). |
| `RULES.md` | `omp/RULES.md` | Hard rules. omp drops every `AGENTS.md` for subagents but keeps `RULES.md`, so shared rules live here. |
| `APPEND_SYSTEM.md` | `omp/APPEND_SYSTEM.md` | Makes the main session the orchestrator (see Orchestrator mode); omp loads it for the main session only. |
| `mcp.json` | `omp/mcp.json` | Copied once (below). Maintained separately from OpenCode. Private URLs and credentials are not stored in the seed. |
| `skills` | `omp/skills` | Sanitized copies of shared skills; Claude retains the full skill set. |
| `commands` | `claude/commands` | Same markdown format. Commands in a subfolder (`ce/`) are not loaded; omp's native scan is not recursive. |
| `dfwsc-hooks` | `claude` | Managed bridge assets, kept outside OMP's native `hooks` discovery path. |
| `~/.agents/commands` (not under `agent/`) | `omp/commands` | Commands for omp only: `/ship`, `/land` and `/wrap` (below). |
| `agents`, `extensions` | `omp/agents`, `omp/extensions` | Linked only when the source folder exists. `extensions` (the delegate gate and hook bridge) is linked first, so a refused `skills`, `commands` or `agents` folder of your own still leaves the gates installed; the refusal still fails the run. |
| `config.yml` | `omp/config.yml` | Copied once, never replaced (below). |
| `rules/jc-private.md` | `~/.claude/omp/private-all.md` | Linked only when that file exists; anything else already there is kept (below). |

## Private rules

omp does not read `~/.claude/CLAUDE.md`. `AGENTS.md` (main session) and `RULES.md` (every
session) are omp's own text, written from it. What must not be in this repo lives in two
files of yours, outside any repo:

| File | Reaches | How |
|------|---------|-----|
| `~/.claude/omp/private-main.md` | main session | `@` import in `AGENTS.md`. Without the file omp leaves the path as text. |
| `~/.claude/omp/private-all.md` | main session and subagents | Setup links it to `~/.omp/agent/rules/jc-private.md`; it needs `alwaysApply: true` frontmatter. Rerun setup after creating it. |

`~/.claude/omp/source.sha256` holds the sha256 of the `CLAUDE.md` those rules were written
from. The `rules-drift` extension shows one line at the start of an interactive main session
when the file differs or the record is missing; it never blocks and prints no content. After
bringing the omp rules up to date, accept the new version:

```sh
sha256sum ~/.claude/CLAUDE.md | cut -d' ' -f1 > ~/.claude/omp/source.sha256
```

## /ship

`/ship [--base <branch>] [scope note]` takes the current worktree branch to a reviewed, checked pull
request: commit, checks, an independent review, push, one PR with one review comment, fixes and the
check wait. Typing it authorizes those steps for that run only; merging stays with you. The text is
`omp/commands/ship.md`. It lives in `~/.agents/commands` so Claude Code's own `/ship` is not affected.
A project's `.omp/commands/ship.md` or `.claude/commands/ship.md` takes precedence over it (omp's `omp://slash-command-internals.md`, "Provider precedence"). Setup
replaces only its own link there; your own folder or link is refused and left as it is.

## /wrap

`/wrap [scope]` inventories the open session, git, GitHub and memory items, resolves them one at a
time and performs no destructive or publishing action you have not approved. It is an omp-only
command: the text is `omp/commands/wrap.md`.

## /land

`/land [PR number or URL]` is for after you have merged a pull request. It removes that PR's
worktree and local branch, fast-forwards the base branch in the primary checkout and reports what
is left. The text is `omp/commands/land.md`; every decision is made by `claude/bin/wt-reap --pr`,
run through the `dfwsc-hooks` link.

- Removal needs a positive answer from every check. An error, a timeout, an installed tool that fails
  (`git`, `docker`, `crontab`), an unreadable path, a file too large to read (64 MiB) or a check that
  does not finish keeps the worktree and names the reason. A tool that is not installed is fine.
- The branch and its worktrees go together or not at all. They stay if the local tip is not the
  PR's head commit, the branch is a symbolic ref, `origin/HEAD` is unset, the merge was reverted,
  another open PR uses or targets the branch, the name is long-lived (main, master, trunk, dev,
  develop, staging, stage, stg, prod, production, release, releases/\*, release-\*, qa, next, gh-pages,
  integration, testing, any case), or anything there is uncommitted, untracked, stashed, locked, in
  the middle of a git operation, ignored and not an identical copy of a file in the primary, a
  repository or linked worktree of its own (dependency caches included; this also applies to plain
  `wt-reap`), linked to or named by live settings, used by a process or container, or changed in the
  last 10 minutes. All quick checks run once more just before each removal.
- The tip is kept as `refs/landed/<branch>` and the restore command is printed. The remote branch is
  never deleted. Only the base branch's tracking ref is written: no tags are touched and nothing is
  pruned.
- The primary checkout is left alone when it is not on the base branch, has diverged, or an incoming
  file would touch a modified, untracked or ignored file there (a fast-forward overwrites ignored
  files without saying so). The files are named with what to do first.
- The update moves to exactly the commit that was compared, and only if the base branch is still
  checked out. No pull command is ever printed: run `/land` again, which compares afresh. When git or
  a hook refuses the update, the `wt-reap --pr <n> --apply` line is printed for your own terminal.
- A process counts as using the worktree by path, and by device and inode for its current directory,
  root, program and open files, so a sandbox that shows it elsewhere counts. A docker container that
  mounts the worktree or any folder above it keeps it. A file hard-linked from a package store does
  not count for a process that runs or holds it by a name outside the worktree, in the same mount
  namespace; one in a sandbox still counts.
- Live settings means links and config text under `~/.omp`, `~/.claude*`, `~/.agents`, `~/.config`
  (systemd user units, git, zsh, fish and OpenCode, plugin code included), `~/.codex`, `~/.hermes`
  (profiles included), `~/.local/bin`, the local agent tooling folder under `~/.local/share` and `~/.local/share/systemd/user`,
  the shell startup files, `~/.gitconfig`, the primary's `.git/config` and hooks, `core.hooksPath` and
  your crontab. The account's own home is searched too when `HOME` differs, as are the folders
  `XDG_CONFIG_HOME` and `XDG_DATA_HOME` point at. Files are read whatever their extension. Only the path is reported, never the text.
- The environment cannot weaken a check (this also applies to plain `wt-reap`): `GIT_*` (except the
  SSH and askpass ones) and exported shell functions are dropped, the local docker sockets are asked
  besides the one `DOCKER_HOST` or the context selects, and any `WT_REAP_*` test input stops a real
  run with exit 2. `WT_REAP_TEST=1` is accepted only with its own `gh` and only local remotes.

Limits:

- Not read: binary files; files ending in `.db`, `.sqlite`, `.sqlite3`, `-wal`, `-shm`, `-journal`,
  `.ldb`, `.log`, `.jsonl`, `.gz`, `.zip`, `.tar`, `.zst`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`,
  `.ico`, `.woff`, `.woff2`, `.ttf`, `.pyc`, `.so`, `.pack`, `.idx` or `.wasm`; and everything under
  folders named `projects`, `sessions`, `logs`, `log`, `cache`, `Cache`, `caches`, `.cache`,
  `history`, `History`, `file-history`, `todos`, `shell-snapshots`, `paste-cache`, `transcripts`,
  `tmp`, `.tmp`, `backups`, `debug`, `telemetry`, `statsig`, `plans`, `tasks`, `jobs`,
  `node_modules`, `site-packages`, `__pycache__`, `.git`, `workspaceStorage`, `globalStorage`,
  `Local Storage`, `IndexedDB` and `Session Storage` (links there are still followed). Under
  `~/.codex` and `~/.hermes`, `sessions`, `logs`, `log`, caches, `node_modules`, `__pycache__`,
  `venv`, `.venv`, `.git`, `tmp`, `.tmp` and `checkpoints` are not entered at all. Settings outside
  the places above are not seen.
- A file you cannot read in those places keeps every worktree until you fix its permissions.
- Codex lists trusted project folders in its config, so a worktree you trusted there stays until you
  remove that entry.
- Processes of other users cannot be inspected. Processes inside docker containers, and your own
  session daemons that hide themselves (systemd, ssh-agent, gpg-agent, gnome-keyring in their systemd
  units, and sshd logins), are not inspected either; the report counts them. Any other process of yours
  that cannot be inspected keeps the worktree, an ssh-agent started by hand included. Podman
  containers are not checked.
- A revert is found by commit message only.
- Commits reachable only from a removed worktree's detached-HEAD reflog are not saved.
- Ignored dependency caches, and names matching your own `wt-reap/ignorable` globs, are dropped with
  the worktree (secret-looking names and repositories excepted).
- A change made after the last check and before the removal, or after the report and before you run a
  printed command, is not seen.
- `/land` runs the check three times per worktree (report, apply, and just before removal). One
  check takes about 12 seconds on a large home folder and 35 to 60 or more on a loaded machine or a
  cold cache, so expect 35 to 45 seconds in all, and minutes under load.

## config.yml and mcp.json are copies

omp rewrites `~/.omp/agent/config.yml` whenever a setting changes (the settings UI,
`omp config set`), and writes `mcp.json` on `/mcp add`, `/mcp enable`, `/mcp disable` and
`/mcp reauth` (mcp-config.md in omp's docs), including through a symlink, so a link would edit this repo
behind your back. Setup copies each file only when it does not exist and leaves an
existing one alone, printing a note when it differs from the repo. To pick up later
repo changes to `mcp.json`, diff `~/.omp/agent/mcp.json` against `ai-code-agents/omp/mcp.json`
and merge by hand (or add the server with `/mcp add`). The seed carries three settings, plus the model roles, fallback chains and presets (see "Model roles" and "Model presets").

- `skills.enableAgentsUser: false`: `~/.agents/skills` holds the Codex copy of the same
  skill names, and without this omp lists the overlap as extra, namespaced skills
  (68 instead of 51 in a check).
- `disabledProviders: [openrouter, huggingface]`: omp picks up `OPENROUTER_API_KEY` and
  `HF_TOKEN` from the shell and lists those providers as usable, so it could reach
  metered models on its own. Disabling them keeps it off those providers.
- `models.noJudge: true`: omp's default `judge` role chain includes Jev models on
  typesafe, opencode-go and openrouter. With this set, judge calls stay on the
  session model's provider.

Metered or Jev calls need the owner's approval for each run, so these two settings
are part of setup, not optional tuning.

When a `config.yml` already exists (omp writes one on first run), setup never edits
the file. It asks omp, one key at a time. If `omp` is on PATH and
`omp config get skills.enableAgentsUser` or `models.noJudge` does not read back the
wanted value, it runs `omp config set` for that key. For `disabledProviders` it reads
the current list and adds only the missing ids, keeping every other entry (for
example `["mycorp"]` becomes `["mycorp","openrouter","huggingface"]`). If the value
cannot be parsed as a list of strings, or `python3` is missing, it writes nothing and
prints the command. Without `omp` on PATH it prints the commands for you to run. A
second run changes nothing.

## MCP connector setup

omp expands `${VAR}` in MCP `url`, `args` and `env` when it discovers `mcp.json`; an
unset variable stays as literal text. Set these in your shell or secrets file:
`NEXTCLOUD_URL`, `NEXTCLOUD_USER`, `NEXTCLOUD_PASSWORD`,
`COOLIFY_URL`, `COOLIFY_TOKEN`, `SUPABASE_MCP_PROJECT_REF`, `SUPABASE_ACCESS_TOKEN`.
The `stripe` server sources `$HOME/.secrets`. Remote servers that use OAuth are
authorized with `/mcp reauth <name>` inside omp.

- `shopify-dev-mcp` requires `npx` (provided by npm) on `PATH`. omp starts it with
  `npx -y @shopify/dev-mcp@latest`.

The omp seed shares some connectors with OpenCode but does not copy its config.
It does not include OpenCode's repository-specific servers (which depend on
wrapper scripts outside this repo), its disabled `supabase-oauth` entry, or its
Playwright profile and output directories.

## Verify without a model call

Use a throwaway home so the real `~/.omp` stays untouched:

```sh
export HOME="$(mktemp -d)"; ./setup-agent-configs.sh omp
omp render-system        # omp rules present, skills listed
omp skill list --json    # each skill name once
```

`omp render-system` shows these rules after the `# omp global instructions`
heading. omp creates its own databases under `~/.omp/agent` the first time it runs.

## Agents

`omp/agents/` holds 18 agents converted from `claude/agents/` (Explore, Plan,
antipattern-sniffer, backend-architect, check, codebase-analyzer, codebase-locator,
context-synthesis, database-optimizer, deployment-engineer, devops-troubleshooter,
executor, frontend-developer, general-purpose, git-workflow, orchestrator,
performance-engineer, test-automator) plus the omp-native `reply-drafter` (see
[Hidden replies](#hidden-replies)). Setup links the folder to
`~/.omp/agent/agents`. omp does not read `~/.claude/agents` (different schema).

Tool names map one to one: `Read` to `read`, `Glob` to `glob`, `Grep` to `grep`,
`Write` to `write`, `Edit` to `edit`, `Bash` to `bash`, `Task` to `task`. Each agent
keeps the tool set its Claude file had. Claude `effort` became `thinking-level`, and
Claude `skills:` became `autoloadSkills`. `general-purpose` declares no tools.

- MCP: `mcp: none` is set on every agent except `git-workflow` (`supabase`,
  which must match the server names in `mcp.json`). omp's `tools` list does not govern
  MCP tools, which is why `mcp` is set explicitly.
- Delegation depth: omp's `task.maxRecursionDepth` defaults to 1, so a subagent
  cannot spawn another. `orchestrator` is the persona of the main session (see
  Orchestrator mode); spawned as a subagent it cannot delegate further because it has
  no `task` tool.
- `git-workflow` autoloads the sanitized copies linked under `~/.omp/agent/skills`; its hook helper paths use the separately linked `~/.omp/agent/dfwsc-hooks` folder.

## Model roles

Agent files name roles only, never a provider or model id, in an ordered list that
omp tries in turn (ChatGPT first, then Claude):

| `model:` line | Agents |
|---------------|--------|
| `@sub-small, @claude-small` | Explore, check, codebase-locator |
| `@sub-work, @claude-work` | backend-architect, codebase-analyzer, context-synthesis, database-optimizer, deployment-engineer, devops-troubleshooter, executor, frontend-developer, general-purpose, git-workflow, performance-engineer, test-automator |
| `@claude-review, @claude-work` (Claude only) | antipattern-sniffer |
| `@sub-deep, @claude-opus` | Plan, orchestrator |
| `task.agentModelOverrides` `@sub-small, @claude-small` | omp's bundled `scout` and `sonic` (set in `config.yml`, so they follow every preset) |
| `task.agentModelOverrides` `@claude-review, @claude-work, @sub-work` | omp's bundled `reviewer` (own default `@slow`) and `security-reviewer` (no model line, so the parent's model) |

omp's bundled `task` agent uses the `task` role, which the seed sets to `openai-codex/gpt-5.6-luna:high`; an unset non-default role resolves to the parent's model, so `test/config-presets.test.mjs` checks that every bundled agent (scout, sonic, task, reviewer, security-reviewer) lands below `default` in the seed and every preset.

`antipattern-sniffer` is pinned to Claude; `Plan` and `orchestrator` use `@sub-deep, @claude-opus`.

The seed `config.yml` defines these roles, so a new machine starts with working tiers
after `/login` for both providers:

| Role | Model |
|------|-------|
| `sub-small` / `sub-work` / `sub-deep` | `opencode-go/subq-savant-1.4-free` (small by role, size unverified) / `openai-codex/gpt-5.6-luna` / `openai-codex/gpt-6.1-sol:high` (chain: `claude-opus-5-5`, then `claude-sonnet-5-5:high`) |
| `claude-small` / `claude-work` / `claude-deep` / `claude-opus` | `anthropic/claude-haiku-5-5` / `claude-sonnet-5-5` / `claude-sonnet-5-5:high` (no agent uses it now) / `claude-opus-5-5` |
| `claude-review` | `anthropic/claude-sonnet-5-5` (high-risk review only; Sonnet in every preset) |
| `default` / `smol` / `slow` | `openai-codex/gpt-6.3-astra` / haiku / opus |

Tier rule (JC, 2026-12-20): every model a subagent can get is at least one tier below the setup's
`default`, fallback chains included. The exception is `claude-opus` and `sub-deep` (Plan and orchestrator: sub-deep first, claude-opus when it is unavailable), which may
equal the `default` tier, and `claude-review` under `codex-sol` only, so the high-risk reviewers (`antipattern-sniffer`, `reviewer`, `security-reviewer`) run on Sonnet there while `claude-work` stays on Haiku (JC, 2026-12-31). `sub-deep` is the non-Claude twin of `claude-opus`: gpt-6.1-sol:high in the seed, `codex-sol` and `codex-astra-claude-workers`, and the preset's own `claude-opus` value under the Claude presets. `claude-opus`: in each setup it is the strongest Claude model at or below `default`'s tier (opus where `default` is astra, opus or fable; sonnet:high under `codex-sol`). Tiers, from the fallback chains: small = luna, haiku (and the
OpenCode Go models); middle = sol, terra, sonnet; large = astra, opus; top = fable. `test/config-presets.test.mjs`
checks it for the seed and every preset over `sub-small`, `sub-work`, `claude-small`, `claude-work`,
`sub-deep`, `claude-deep`, `claude-opus`, `claude-review`, `task` and `smol` (`task` and `smol` are the roles omp's built-in `task` and `sonic` agents use).
`plan`, `slow` and `advisor` are not checked: no agent file uses them. `sub-small` is the free OpenCode Go
model: free for a limited time, a daily request limit, requests retained by the provider but not used for
training (https://opencode.ai/docs/go/). Never use the `*-contributor` models there: their prompts are used
to train models. The free-model watcher refreshes each eligible no-training model's chain to the remaining eligible models in deterministic order, then `anthropic/claude-haiku-5-5`; when no eligible model remains, it leaves a Haiku-only fallback and restores the free walk when one returns. A lookup spends Claude quota only after the free pool has been exhausted. A CLI `use ... --allow-trains|--allow-unknown` selection is retained only for the exact active top-level `sub-small` while its terms and capabilities remain unchanged; a check running at the same time refuses the CLI selection.

Per-tier Claude fallback (JC, 2026-12-20): when a non-Claude tier model fails (error, rate limit, out of usage), its chain tries the matching Claude model first: small (`subq-savant-1.4-free`) to Haiku, work (`gpt-5.6-luna`) to Sonnet, deep (`gpt-6.1-sol`) to Opus. Chains are keyed by model, so every role that uses that model inherits the fallback (`task` and `smol` on luna reach Sonnet). The tier test walks the whole transitive chain, including past each counterpart, and tier-checks every model it reaches. The only models allowed at or above the parent are an explicit exact list keyed by setup, role and model (`TIER_EXCEPTIONS`): the matching Claude model and what its own chain reaches. Today that is `codex-sol` only: `sub-work`, `task` and `smol` (luna) reach Sonnet and then `gpt-6.2-sol`, the parent itself; `sub-deep` (`gpt-6.1-sol`) reaches Opus and then `gpt-6.3-astra`, a tier above the parent. The test fails if a violation is missing from the list or an entry no longer applies.

What happens after the first Claude fallback also fails, per tier: small free workers exhaust the watcher-maintained no-training pool, then Haiku; work (luna) goes Sonnet, then `gpt-6.2-sol` (Sonnet's chain), with `opencode-go/gpt-5.6-luna` and Haiku next in luna's own chain; deep (`gpt-6.1-sol`) goes Opus, then `gpt-6.3-astra` (Opus's chain), with `claude-sonnet-5-5:high` next in sol's own chain. A test pins that each tier's first fallback is its Claude counterpart and that a non-allowlisted edge to a higher model still fails.

`tiny` is not seeded: on this machine it points at a local model (`local/qwen3-1.7b`)
that another machine would not have. Set it with `omp config set modelRoles.tiny <selector>`.

Billing: JC decided on 2026-12-13 to use the Claude login (`anthropic/` models) in omp.
Anthropic's public pages do not state how third-party tool use on a subscription login
is billed, so this is the owner's call, not something the docs settle. Roles are aliases,
so the `claude-*` roles and `default` can point at `openai-codex/` models with no change
to the agent files.

The hook bridge blocks a task with an unmapped `@role` rather than leaving it to
OMP's fallback behavior. List the ids your account has with `omp models anthropic`
and `omp models openai-codex`.

The main session's model is `modelRoles.default` (or `omp --model <selector>` per run);
the `orchestrator` agent's own `model` line does not set it.

Falling to the next model in an agent's list when ChatGPT is not logged in or
unavailable at spawn is automatic. For a rate limit in the middle of a run, the seed's
`retry` block applies: `modelFallback` and `rateLimitWalksChain` are on, and
`fallbackChains` maps every model used in a role or preset, keyed by
`provider/model` without a thinking level (omp matches a role such as `:high` to the bare key), to the other subscription (Claude to ChatGPT and back). With
`omp --offline` the walk is limited to the same provider.

## Model presets

`config.yml` defines five presets under `modelPresets`, using `anthropic/` and
`openai-codex/` models (and `opencode-go/` for `sub-small` in every preset whose `default` is not Claude, enforced by a test):

| Preset | Main (`default`) | `sub-small` / `sub-work` | `smol` / `task` |
|--------|------------------|--------------------------|-----------------|
| `claude-opus` | opus-5-5 | haiku / sonnet | sonnet / sonnet |
| `claude-fable-max` | fable-5-2 (thinking max) | haiku / sonnet | sonnet / sonnet |
| `claude-fable-codex-workers` | fable-5-2 | subq-savant-1.4-free / gpt-5.6-luna | luna / gpt-5.6-luna |
| `codex-sol` | gpt-6.2-sol | subq-savant-1.4-free / gpt-5.6-luna (`claude-work`, `claude-deep` = haiku; `claude-review` = sonnet; `claude-opus` = sonnet:high; `sub-deep` = gpt-6.1-sol:high) | gpt-5.6-luna / gpt-5.6-luna |
| `codex-astra-claude-workers` | gpt-6.3-astra | subq-savant-1.4-free / sonnet | sonnet / sonnet |

A preset is a named set of `modelRoles` plus a `defaultThinkingLevel`. Switch with
`omp --preset <name>` at start, or inside a session with `/model`, `ctrl+p` (cycle
models) or `/modelpreset`. With no flag nothing from `modelPresets` is used.

- In omp 19.6.1 the active preset overlays the configured roles; an explicit `null`
  masks a role. Every preset names the seven managed tiers (`sub-small`, `sub-work`, `sub-deep`,
  `claude-small`, `claude-work`, `claude-deep`, `claude-opus`) and `claude-review`, so their routes are deliberate.
  An existing `config.yml` needs `claude-review` added by hand (top `modelRoles` and each preset) before it
  gets these agent files: the hook bridge refuses a task call that names an unmapped role.
  The `claude-*` roles stay on Claude in every preset because
  those agents are Claude-pinned; `antipattern-sniffer` keeps
  running on Claude even under `codex-sol`.
- omp applies only `modelRoles` and `defaultThinkingLevel` from a preset; the seed no
  longer carries the ignored `advisorEnabled`. The roles `image`, `web`, `dictation`,
  `speech`, `uncensored` and `judge` were dropped because no provider here serves them.
- `test/config-presets.test.mjs` checks the tier roles, the provider list and the
  fallback chains.

`setup-agent-configs.sh` seeds `config.yml` only when `~/.omp/agent/config.yml` is
absent. On a machine that already has one, copy the `modelPresets` block and any missing
`retry.fallbackChains` entries into it by hand.

## Codex usage switch

`omp/extensions/codex-usage-switch/` keeps ChatGPT/Codex as the default and moves work to Claude before
Codex runs dry: at **20% or less left in the 5-hour window** or **10% or less left in the 7-day window**.
It moves back once both windows are above their line plus a 5-point margin (more than 25% on 5h and more
than 15% on 7d), so a value hovering at the line cannot flap.

Why not omp's own setting: `retry.usageReservePct` is one percentage, applied to the worst window of an
account (`remaining = 1 - max(used)` over its windows), and `auth.accountPolicies[].reservePct` is the same
single number per account, so neither can be 20 for one window and 10 for the other. A fallback that omp
makes before a prompt is also pinned for the session: `fallbackRevertPolicy: cooldown-expiry` does not undo
it. (Read from the omp 19.7.0 binary; not run live.) Leave `usageAwareFallback` and `usageReservePct: 10` as
they are: they still guard a hard limit, and this extension acts first.

How it behaves:
- Main session: checks at session start and before each new prompt (`input` event), never mid-turn and not
  while the session is busy. Switching sets the model and restores the thinking level on the way back. One
  line is shown per switch and per switch back.
- Claude target: the first `anthropic/` entry of the Codex model's `retry.fallbackChains` list (read from
  `config.yml`), thinking suffix included. Nothing is hardcoded. Only a Claude model with a subscription
  usage report is used, never an API-key provider.
- Subagents: `before_subagent_spawn` resolves the agent's model list (`@sub-work, @claude-work`, `pi/...`,
  nested roles) through the active `modelRoles` (preset included, same API the hook bridge uses). When the first
  entry lands on `openai-codex` while Codex is low, it uses the agent's own next `anthropic/` entry (the agent
  author's stated choice, reported as "agent role"), else the model's `fallbackChains` Claude target ("fallback
  chain"). Roles that resolve to `anthropic` or `opencode-go` are never touched. It never changes the parent.
  Not covered: a chain that reaches `openai-codex` at runtime after the free model fails (the free model falls
  to Haiku, and Haiku's own chain then falls to `gpt-6-luna`; omp follows the active model's chain); only
  omp's 10% reserve guards that.
- Usage data: omp's own cache (`authStorage.usage.reports`, the call behind `omp usage`), no extra polling.
  A report older than 30 minutes, a window that already reset, a missing window or any read error counts as
  unknown and keeps the current model.
- Claude near its own limit (10% or less left in a shared window): stays on Codex and says so once.
- A model you pick by hand (`/model`, a role switch, omp's own fallback) is respected for the rest of the
  session: if it clashes with the threshold one line says so and the model is left alone.
- Any error is silent; a prompt is never blocked. Off switch: `OMP_CODEX_USAGE_SWITCH=off`.
- Thresholds are configurable from a top-level `codexUsageSwitch` section of the live `config.yml` (read-only
  here, read once per session; absent means today's values). Keys, percent left 0-100: `fiveHourTrigger: 20`,
  `fiveHourReturn: 25`, `sevenDayTrigger: 10`, `sevenDayReturn: 15`. Codex moves to Claude at or under a
  trigger and back above both returns. A trigger given alone gets a return 5 above it. A pair that is not a
  number, is outside 0-100 or has a return below its trigger falls back to the defaults for that window, with one
  warning per session. omp rewrites `config.yml`; whether it keeps an unknown section on its own rewrite has not
  been checked live, so re-check the section after changing settings in omp. The seed `config.yml` does not
  carry the section.
- Per-slot thresholds, so the slots switch one at a time instead of together. Codex usage is one account-wide
  figure (the lowest shared row per window, rows for a single model tier ignored), so every slot sees the same
  percent left and the stagger comes from each slot's own line. Percent left, 5-hour / 7-day trigger, return 5
  above each: mid (`sub-work`) 30 / 20 switches first, high (`sub-deep`) 25 / 15, the orchestrator (the
  session's own model) 20 / 10 last. A Codex subagent whose agent file does not start with `@sub-work` or
  `@sub-deep` keeps 20 / 10. The slot is read from the spawn event's `modelRole`: omp resolves every configured
  `@role` into concrete model ids before calling `before_subagent_spawn`, so `patterns` holds ids, and the role the
  agent declared first (and that is set) arrives bare in `modelRole` (`sub-work`; also for a
  `task.agentModelOverrides` or request model, taken from whichever source won). The alias in `patterns` is only a
  fallback for a role that is not set. A per-call model has no role, so it runs at 20 / 10. The slot is never
  inferred from the model id, so two roles on one model are decided separately. (Contract read from the installed
  omp binary on 2026-12-20, not from a live spawn.) Each slot has its own latch and notices: one switching or recovering never moves another.
  Config, per slot and per window, under `codexUsageSwitch`:

  ```yaml
  codexUsageSwitch:
    slots:
      mid: { fiveHourTrigger: 30, fiveHourReturn: 35, sevenDayTrigger: 20, sevenDayReturn: 25 }
      high: { fiveHourTrigger: 25, sevenDayTrigger: 15 }
      orchestrator: { enabled: false } # never pre-emptively switched; omp's own fallback still applies
  ```

  A key under `slots.<slot>` wins for that slot; otherwise a top-level key above is the base for every slot not
  set explicitly (so a top-level `fiveHourTrigger` replaces the staggered default for that window); otherwise
  the default above. An invalid top-level value falls back to each slot's own staggered default for that window
  (not the plain 20 / 10), and the warning says so. `enabled: false` excludes a slot from the switch (omp's own fallback chain still applies if
  a request fails). Invalid values fall back for that window with one warning per session that names the value used.

It lives in the repo's `extensions/` folder, so the live `~/.omp/agent/extensions` link picks it up once this
is merged and pulled in the primary checkout; no config line is needed. Checked live on 2026-12-20 with a temp copy whose 5h threshold was raised so current usage counted as low
(`omp -p -e <copy>`): the parent moved to Claude before its first request and an `executor` worker ran on
`anthropic/claude-sonnet-5-5` (session log). Switching back is only tested with fixtures.

### Turning the ChatGPT guard off (`/codex-guard`)

Two guards keep ChatGPT/Codex from being used to the end: ours (the early switch above, at each slot's limit) and
omp's own usage reserve (`retry.usageAwareFallback` with `usageReservePct`, which leaves a Codex model once it is
inside the reserve, before any request). `omp/extensions/codex-guard/` adds one command for both:

- `/codex-guard off` turns the guard off for 5 hours from when it is typed, then it is on again by itself. Typing
  `off` again restarts the 5 hours. `/codex-guard on` ends it early. `/codex-guard` shows the status: on or off
  (with the time it comes back, local), the percent left when readable, and each slot's limit. Anything else
  prints the usage line and changes nothing.
- While off, nothing moves a Codex model to Claude early, for the parent or any subagent: guard A does nothing,
  and omp's reserve is lifted **for `openai-codex` only** (the same way `free-model-reserve` wraps
  `authStorage.health.model`, a `reserve` result is reported healthy). Claude, OpenCode Go and every other
  provider keep their reserve. When a request then fails for being out of usage, or omp reports Codex depleted,
  the existing fallback chains take over (Opus, Sonnet).
- A parent the guard had already moved to Claude goes back to its Codex model at the next prompt, unless a fresh
  report shows Codex really out (0% left). A model picked by hand is never changed.
- The expiry is stored in `~/.local/state/omp-codex-guard/state.json` (`XDG_STATE_HOME`, or `OMP_CODEX_GUARD_STATE`
  for a full path), shared by all sessions and surviving restarts; it is never in `config.yml`. No timers run:
  every prompt, subagent spawn, startup screen and status read compares the clock to the stored time, so a
  running session returns to the normal limits at its next prompt or spawn (one line "ChatGPT guard is back on",
  once per session, for any parent model, a hand-picked one included, which is never changed) and the reserve comes back at the same moment. A missing, corrupt or non-numeric file, or an
  expiry further ahead than the duration (the clock was changed), means the guard is on. Writes are atomic.
- The duration is `codexUsageSwitch.guardOffHours` in `config.yml` (default 5, a number above 0 up to 336);
  an invalid value uses 5 and adds to the usual single threshold warning.
- `OMP_CODEX_USAGE_SWITCH=off` at launch still works as before: it removes the early switch (guard A) for that
  session for good. It does not touch omp's reserve; `/codex-guard off` does both for a time. The status says
  when the variable is set.
- The startup screen shows `ChatGPT guard: off until 9:40 PM, using it until it runs out` first when off, and its
  rows show what will really run (Codex, unless a report shows it out).
- Limits (from the installed omp's source, not run live):
  - Startup order: this applies only to a session launched with a model pattern (`--model` / `--models`). omp's
    creation-time reserve preflight for those patterns runs before any extension can reach the auth storage (a
    factory gets no registry or storage handle), and the wrap is installed at `session_start`, so such a launch can
    start on Claude because of omp's reserve even with the guard off. A plain launch on the configured `default`
    role is not affected: its checks run at prompt time, after the wrap is in place. A model you chose on purpose
    looks the same as a fallback from here, so nothing is switched; when the guard is off and a fresh session is on
    Claude while the default is Codex, one notice says so without naming a cause and points to `/model`. A resumed
    session is not touched. `free-model-reserve` has the same ordering limit (not changed here).
  - Subagents: the task executor hands its child session the parent's `modelRegistry` and `authStorage`, so the
    parent's wrap should reach them; that is read from source and unproven live.
  - When `health.model` is missing or renamed the wrap is not installed. Then `off`, the status and the startup
    screen say omp's own 10% reserve is not lifted, instead of claiming Codex is used to the end.
  - Guard off with usage unreadable or stale: a parent the guard had moved to Claude returns to Codex (only a fresh
    report showing 0% keeps it there); omp's chain still handles a real depletion.
  - omp ranks accounts with its own `inReserve` flag; with several ChatGPT accounts it still prefers one outside the
    reserve. Only the `health.model` result is lifted.
  - The duration is read from `config.yml` each time the state is read, so editing `guardOffHours` mid-session does
    not make a valid expiry look too far ahead.
- Not tested live: a real omp session with the command typed, and omp's reserve against a real Codex plan.

## Hidden replies

Opt-in. By default the main session answers ordinary replies directly, in its own words, at most 1000
characters unless JC asks for more, and never with a bare marker as the answer (the "Ordinary replies"
line of `omp/APPEND_SYSTEM.md`; a prompt rule, not a gate). The workflow below runs only when JC asks
for `reply-drafter`: it bounds the hand-back and shows the full draft only on request. omp 19.8.14 has
no hook that holds an ordinary reply before it is displayed, so it does not claim a hard pre-display cap.

1. When JC asks for it, the main session delegates composition to `reply-drafter`
   (`omp/agents/reply-drafter.md`).
   The agent is `blocking: true`, so omp runs it inside the `task` call and the settled result comes back
   as that call's own tool result. (A background `task` spawn returns at once and its result arrives
   later as an async-result message that no extension hook can rewrite; that is why the agent is
   blocking.) Its only tool is `hidden_reply_save`, registered by `omp/extensions/hidden-reply/` and
   usable by this agent alone. The tool mints the id (`hr-` and 12 random hex digits, never chosen by a
   model), stores the full draft in `<session artifacts>/hidden-reply/<id>.md` (folder `0700`, file
   `0600`) and returns the marker `[hidden-reply id=<id>]`. A draft over 1 MiB, an empty draft, or a
   folder that is a symlink, owned by someone else or not made private is refused and nothing is written.
2. The agent hands back a marker, the acceptance lines the existing handback gate wants and a preview,
   at most 1000 code points.
3. The extension's `tool_result` hook runs on that `task` result in the main session, before the parent
   model sees it. For each `reply-drafter` result it finds the host-owned span `<output>\n<result output>\n</output>`
   by that exact string (never by searching for delimiters, which a child can forge) and replaces it
   with the host's own body. A saved draft gets the marker for the draft the host really saved for that
   subagent, then the child's preview with every marker-shaped `[hidden-reply ...]` removed, then the `[` of any opener that removal rejoined (a nested marker) made inert (`&#91;`), and every
   `<output>`, `<task-result` and `<task-summary` tag made inert (`&lt;`), cut to exactly 1000 code points (999
   plus an ellipsis, never inside a surrogate pair). A run that failed, was aborted or saved nothing gets
   `[hidden-reply NOT SAVED]` and a fixed notice only: the child's own text, including its
   `draft saved : met` line, is discarded. The same text goes to `details.results[].output`. If any
   span is missing, appears twice, or is split across blocks, the whole result is replaced by a bounded
   "layout not recognised, withheld" notice (sibling outputs in that call are lost with it). The
   parent shows that hand-back only.
4. The user sends a bare `expand` (any case, surrounding spaces) or `/expand [id]`. The extension
   answers itself, with no model call, in a display-only row that is saved in the session but never
   sent to the model. A bare `expand` follows the outcome of the newest draft attempt: if that attempt
   was not saved it says so and does not fall back to an older draft; `/expand <id>` still reaches an
   older one. Repeating `expand` shows the same draft.

Other behavior of `expand`: no saved draft gives `No saved reply in this session.`; an unknown id gives
`No saved reply <id> in this session.`; a malformed id (anything but 3 to 40 lowercase letters, digits
and dashes) is refused; an empty draft, or a file or folder readable by group or others, is refused.
Without a UI (`--mode rpc --no-ui`, print) a refusal is sent as a display-only
`hidden-reply-notice` row instead of `ui.notify`, which such hosts drop. The extension reads only
`<this session's artifacts>/hidden-reply/`, follows no symlink, and never looks at another session, so
`/new` or a resumed other session starts with nothing to expand. Any other message that merely starts
with or contains the word (`expand the table`) goes to the model as usual.

Limits, stated plainly:

- A session keeps at most 200 drafts and 64 MiB of them; a further save is refused and reported as
  `NOT SAVED`. Reads open the file with `O_NOFOLLOW` where the platform has it and check the open handle
  (regular file, same owner, private, same inode `lstat` saw).
- No artifacts directory (a session without a session file) means no private storage: the save is
  refused and the hand-back is `NOT SAVED`; `expand` answers `No saved reply in this session.`
- ACP: the extension runs in ACP sessions as in rpc (`ctx.mode` is `rpc`), but only `/expand [id]` and
  the hook are verified here. A bare `expand` is an `input` hook on plain prompt text and was not run
  against an ACP client; use `/expand` there. ACP clients also get no `ui.notify`; refusals go out as
  the display-only `hidden-reply-notice` row, which an ACP client may or may not draw.
- Progress is not hidden. While the child runs, omp emits `tool_execution_update` events (the
  `hidden_reply_save` call arguments and the child's output, so the whole draft) to every observer: TUI,
  RPC and ACP clients. Extensions can observe these events but have no hook that holds or rewrites
  them, so nothing here can suppress them; the host test records that they carry the draft and that they
  are the only events that do. Do not read "1000 code points" as "never displayed above 1000": it
  bounds the parent model's input, the settled `task` result and the transcript rows only.
- Only a main-session `task` call is rewritten. A `reply-drafter` started by a subagent's own `task`,
  by a background job (`async-result`), or revived later is not covered: no hook sees those results,
  and this is not worked around.
- The cap covers only `reply-drafter` results of a `task` call made by the main session. If a project
  or user agent named `reply-drafter` without `blocking: true` shadows this one (project and user
  agents win over the linked folder by name), the call returns a background-spawn notice and the
  result arrives later out of reach of any hook; the extension then shows a notice that the hand-back
  is not capped. Nothing is claimed in that case.
- The subagent's own transcript (the `hidden_reply_save` call), `agent://<id>`, `history://<id>` and the
  session files hold the full draft, and expanding a tool call in the UI shows it. The workflow keeps
  the full text out of the routine reply, not out of the session.
- The cap is applied after the child finishes; the full text is visible in the child's own view. The
  1000 code points bound the hand-back; the `<task-result ...>` wrapper around it is a few dozen more.
- The hand-back format is written to pass the existing Claude handback gate (Acceptance check and
  `Context docs:` lines) without depending on it; the gate is not modified.
- Checked with a real `omp --mode rpc --no-ui` in a disposable HOME against a scripted endpoint on
  `127.0.0.1` (`test/fixtures/hidden-reply-mock-model.mjs`; no provider, credentials or metered call):
  `test/hidden-reply-host.test.mjs` runs the real `task` tool, the real child and the real hook, and
  covers save, the capped tool result, a forged marker, a forged `</output><task-result>` envelope with a
  sibling task (checked against the host's raw envelope), a failed and a missing save (no
  `met` line survives), an over-1 MiB draft, bare and explicit `expand`, the shadowing notice, and which
  events carry the draft. The tests skip when `omp` is absent.
  Not run: a real model drafting a real reply, and the interactive TUI.

## Codex standby

`omp/extensions/codex-standby/` is loaded by the opt-in launcher above. It holds
new Codex attempts when fresh five-hour usage is **10% or less** (including exactly
10%), lets in-flight work finish, and resumes after a fresh report says usage is
above 10%. Missing, stale or reset usage fails closed. `/codex-standby on|off|status`
controls only the current session; it never writes Guard/config state, switches to
Claude, or changes another session. The hold applies before each physical retry,
so a completed tool side effect is not replayed.

Only `openai-codex` calls are held: non-Codex calls (the Claude main loop and Claude subagents) are not held and keep their retry fallback chains.

It is deliberately separate from the normal `omp` command. The launcher is
tested offline with synthetic usage and an isolated HOME; the PTY test uses
explicit `--extension` paths. Live quota, provider billing, long reset waits and
multi-profile discovery are not covered.

## Session slots

`omp/extensions/session-slots/` shows, at the start of a fresh interactive session, what each of four slots runs
on now and its Claude backup, then asks one Yes/No confirm (Yes is the default). Example:

```
Orchestrator  openai-codex/gpt-6.3-astra  [backup anthropic/claude-opus-5-5:high]
High          anthropic/claude-opus-5-5:high  [Claude already]
Mid           openai-codex/gpt-5.6-luna  [backup anthropic/claude-haiku-5-5]  - usage unknown
Low           opencode-go/subq-savant-1.4-free  [backup anthropic/claude-haiku-5-5]

Keep these for this session?
```

- Slots: Orchestrator is the session's actual model (so `--model` and `--preset` count), High is `sub-deep`, Mid is
  `sub-work`, Low is `sub-small`. A role that is not set shows "not set". The backup is the Claude model the switch
  moves that slot to, chosen by the same function: for Mid, High and Low, the next Claude role on the slot's agent
  line, else the first `anthropic/` entry of the model's `retry.fallbackChains`; for the Orchestrator, the fallback
  chain. The slot's agent line is read at start from the agent files, read-only, merged the way omp merges them: project
  agents (the nearest `.omp/agents` at or above the session's working directory) first, then the user folder
  (`$PI_CODING_AGENT_DIR` or `~/.omp/agent`, then `agents/`); the first to define a name wins. A file is read as omp
  reads it: YAML frontmatter that needs a `name` and a `description`, and a `model:` given as a plain, quoted,
  inline-list (`[a, b]`), block-list or block-scalar (`>-`, `|`) value, with a trailing ` # comment` ignored (a `#` inside quotes or glued to a
  word is kept); an unreadable value gives that agent no line. Files load in omp's order (`localeCompare` on the file name), the first agent of a name wins, and the names `main` and `sub` are not agents. Only regular files (symlinks followed) of at most 64 KB are read, at most 300 per folder, read from a listing that stops after 5000 directory entries (a folder with more counts as unreadable and gives no agent lines, because a partly read folder cannot give omp's first 300 by name), opened non-blocking and checked on the open descriptor, so a FIFO, a device or an oversized file in a cloned repo's `.omp/agents` is skipped (that agent has no line) and never stalls startup. Not covered: agents from installed packages or
  marketplace plugins and omp's bundled agents, which need omp's own plugin resolution (none of the slot agents here
  comes from them). Among agents whose first declared role is the slot's role
  (`sub-work`, `sub-deep`, `sub-small`) the most common line, ties to the earliest agent name. If no agent declares
  the role, or the files cannot be read, the role's own fallback chain is used, as the switch does. An agent that
  declares a different line can be moved to a different target than the one shown.
- A Codex slot at or under its own line (the same decision and per-slot thresholds as the Codex usage switch, same usage
  cache, no extra requests) shows its Claude model as the current one, with the reason, so a partly switched state
  reads correctly (for example Mid on Claude while High and Orchestrator are still on Codex). Unreadable or stale usage
  shows "usage unknown" and the configured model.
- It only displays. Yes and No both change nothing and write nothing (never `config.yml`); No adds a note naming
  `/model` and `omp --preset <name>`. The `session_start` handler returns at once; the usage, config and role reads
  (in parallel, errors swallowed) and the dialog run in the background, and nothing is shown if the session got a
  message or a newer start in the meantime. omp 19.8.6 has
  `ctx.ui.confirm(title, message)` (a Yes/No selector, Yes first); if a build lacks it the text goes out as a
  notification.
- No prompt in print/RPC (no UI), in subagents, or when the session already has messages (resume, reload). Errors
  are swallowed. Off switch: `OMP_SESSION_SLOTS=off`.

## Free OpenCode Go models skip the usage reserve

`omp/extensions/free-model-reserve/` keeps the free OpenCode Go models (`opencode-go/*-free`, such as
`subq-savant-1.4-free`) usable when the Go plan is nearly used up. OpenCode's own docs say a free model still
works at the plan limit, but omp counts it against the plan: the Go usage report is per API key, and
`retry.usageReservePct` (10) falls back before the first request once the weekly window passes 90%. Every live
run showed `usage-preflight` falling to `gpt-5.6-luna` at once.

There is no native per-model switch: the reserve is one global percentage, `auth.accountPolicies` match OAuth
accounts only (`forCredential` returns nothing for an API key), and the other native exits (lower the global
percentage, turn `usageAwareFallback` off, a separate provider entry) also drop the reserve for paid Go,
Codex and Claude models or need a second API key. The extension wraps the one method omp's preflight calls,
`authStorage.health.model`, once per registry (parent and subagents), and reports a free Go model that is
inside the reserve as healthy.

Exempt: only `opencode-go` ids ending in `-free` and not containing `contributor`, in two cases. Inside the
reserve (`reserve` state), and with the plan spent (`depleted`) when `authStorage.limits.credentialBlocks`
shows the credential has no block at all. A refused request, rate limit or 401 leaves a block, so a real failure
keeps the fallback; if the block list can't be read or is empty the extension can't tell and keeps `depleted`.
Unchanged: paid Go models (`deepseek-v4.1-flash`), contributor models, Codex, Claude, unknown usage, and any
real failure of the free model at request time (omp's retry chain handles that). Off switch:
`OMP_FREE_MODEL_RESERVE=keep`. No config line is needed; the live `~/.omp/agent/extensions` link picks it up
once this is merged and pulled.

Checked live on 2026-12-20 (weekly 92%, monthly 88%): a `scout` worker (`@sub-small`, the free model) ran and
finished on `subq-savant-1.4-free` with the extension loaded (`omp -p -e`), and without it the same prompt fell
back with trigger `usage-preflight`. The free model answered a file lookup through the `read` tool in about
20 seconds with no tool-call error. The wrap reaches into omp's internals, so rerun a short worker after an omp
upgrade.

## Orchestrator mode

The main omp session is always the orchestrator. `omp/APPEND_SYSTEM.md` (omp loads
it for the main session only) imports `agents/orchestrator.md` and tells the model
to ignore that file's `tools` and `model` lines. `omp/extensions/delegate-gate/`
enforces it with a deny-by-default tool list for the main agent (it checks
`ctx.agent.kind`; a missing value counts as main).

Main agent tools: `read`, a read-only `bash` (below), `task`, `wait`, `todo`, `ask`, `recall`,
`reflect`, `retain`, `context_notes` and `new_context` (list from `decide.ts`).
The main agent never searches (2026-12-20): no `grep` or `glob` tool, no searching through the shell, and a `read` of a
directory, a glob or a query is refused. It hands every lookup, even a single named path, to a small lookup agent (`scout` or `sonic`
for generic lookup, `codebase-locator` or `Explore` for locating and searching; `check` only runs verification; `codebase-analyzer` is
a specialist route that needs a `Model reason:`); a refusal says so, names those agents and says not to retry. For matching skills, write full VERBATIM
text with write-capable `sonic` to a worker-named result file; the main reads that text before acting. The instructions tell it to `read`
only a worker-named path or full skill text in a result or hand-back, to verify evidence; never read the direct source. The gate itself still allows any plain-file `read` (instruction text, not a hard block)
(APPEND_SYSTEM.md says so and carries one example `task` call that `parent-instructions.test.mjs` runs through the real guards). Subagents keep every search. In `git diff`, `show`, `log`, `blame`, `status`, `rev-list` and `rev-parse` the parent may not pass a pathspec with `*`, `?`, `[` or a leading `:`, a `REV:` or `REV:path` target (read the file instead), `^{...}` or `@{...}`, the empty tree id, a `blame -L` that is not a plain line range, or a `--format` with `%T`, `%t` or `raw` (a tree id). Not covered, known limits: a revision range or two commits with `--name-only`/`--stat` still prints the changed file names (`git diff --name-only <root>..HEAD` lists every tracked file; `git log --name-only` lists names per commit), `git status -uall` lists untracked names, `ls <dir>`, `stat` and `which` still list or probe names (a plain `ls` was kept on purpose), `git log --author` and `gh ... --search` search metadata only, and a `read` of a path that does not exist
is resolved by omp with a workspace suffix search, and an archive path (`x.zip:dir`) can list entries. A relative `read` is judged against `ctx.cwd` (the session folder) when omp gives it, else the process folder.
`read` is limited to plain file paths and omp's internal schemes (`skill`, `local`,
`agent`, `history`, `help`, `omp`, `proc`, `memory`, `rule`, `attachment`); web URLs
(`http`, `https`, `www.`) and every other scheme (`file`, `ssh`, `cfg`, `pr`, `mr`,
`issue`, `mcp`) are blocked. `write` and `edit` stay available only for plan mode:
every target in the call must be a `local://` path made of plain name segments
(letters, digits, dot, underscore, hyphen, not starting with a dot, single slashes,
at most 200 characters). An input shape the gate does not recognise is blocked on
purpose (fail closed), so a legitimate plan edit carrying an unexpected field would
be refused; that has not been tried in a live session. One more `write` passes: a message to a running subagent, input keys `path`, `content` and an optional string `i` only, `path` exactly `agent://<id>` and `content` non-empty text (omp's `agent://<id>` messaging). `<id>` is a letter, then letters, digits, `_` or `-` (64 at most); `all`, `peers`, `model`, `effort`, `parent` and `main` in any case (the last two are omp's aliases for the main agent), numeric (other omp instances) and dotted ids, any suffix, query, fragment, encoding or space, and text that names the off file are refused. Each field is read once, from an own property. The gate does not track which ids this session spawned: a resumed session would lose the list and block real messages, so omp decides whether the id exists. The real limit: a message to an ended or parked subagent of this session is queued and revives it, which spends model usage; a wrong id cannot reach another omp process, since that needs a numeric pid, which is refused. The message text is not checked; the subagent's own hand-back gates still apply. Everything else is blocked, including
`eval`, MCP tools and tools the gate does not know. A blocked call returns a
reason pointing at the `task` tool. Skills and slash commands that ask the model to
run a command now mean delegating that command, unless it is one of the quick
read-only commands below.

The main agent's `bash` is read-only and deny-by-default (`delegate-gate/bash-allow.ts`,
judged in process, no spawn). Everything not listed is refused, and the reason names the
refused word or key:

- Input: only `command` (non-empty string, at most 1000 characters) and an optional `timeout` (1 to 60; 0 and larger
  values are refused). Without `timeout` omp's own default applies, so no command is promised a 60 s cap. Any other key
  (`cwd`, `env`, ...) is refused. `pty`, `notify`, `name` and `ready` are accepted only when absent, null or false (omp adds them as null/false to every call); `pty: true` or any other truthy value is refused by name.
- Grammar: literal words, quotes holding literal text, and the separators `|`, `&&`, `||`, `;`. Refused:
  `$`, backtick, redirects, parentheses, braces, backslash, `!`, newline and other control characters,
  non-ASCII, a leading `~`, unquoted globs, `#` comments, a lone `&`, `NAME=value` words, unbalanced quotes.
- Commands (first word) and flags, by exact spelling only; an unlisted flag is refused, never matched by prefix, because
  git accepts abbreviations (`--ext`, `--outp`). `git`: `status`, `diff`, `log`, `show`, `rev-parse`, `rev-list`,
  `describe`, `branch` (list forms), bare `remote` (no `-v`: URLs can hold tokens), `worktree list`, `stash list`, `tag -l`,
  `blame`, with `--no-pager` as the only global option (no `-C`, `-c`, `--git-dir`,
  `--work-tree`, `--exec-path`, `--config-env`). `gh`: `pr view|list|status|checks|diff`, `issue view|list`,
  `run list|view`, `repo view`, `auth status` (no flags at all; `--hostname` would take any host) (no `api`, `alias`, `extension`, `--web`, `--watch`, `-t`, no `pr merge`).
  Plain readers: `ls pwd stat which date whoami uname`. `head`, `tail` and `wc` only as a later stage of a pipe (the one exception is the whole command `wc -m local://<name>`, which counts a reply draft), with no
  file arguments (a device path such as `//dev/zero` would never end; use the `read` tool for files); `head` and `tail`
  take a count of at most 200 (`-n5`, `-n 5`, `-5`) and no follow flags. `git diff` refuses absolute paths and `..` path
  segments (a plain file compare outside the repo); `gh --repo` and `gh repo view` take OWNER/REPO only (no host, no `.` or
  `..` as owner or repo) and gh refuses URL arguments. `git grep`, `git ls-files`, `git log`/`rev-list` with `--grep`, `-S` or `-G`, recursive `ls`, and `grep egrep fgrep rg ag ack find fd locate tree` (any spelling, path or wrapper, also as a later pipe stage) are refused with a pointer to the lookup agents. `git log` and `git show` refuse `--format`/`--pretty` values with a
  signature placeholder (`%G`, also `%+G`, `%-G`, `% G`), which make git run gpg; `git branch` and `git tag` take `--sort`
  keys `refname`, `version:refname`, `v:refname`, `committerdate`, `authordate`, `creatordate`, `taggerdate` and
  `objectsize` only, each with an optional leading `-`.
  Not on the list: `git config`, `cat`, `sort`, `uniq`, `tee`, `find`, `rg`, `xargs`,
  `echo`, `env`, `jq`, `cd`, anything that writes, tests or builds.
- Output is bounded: `git log` and `git rev-list` need a count of at most 100; `git log -p` and `git log` with a per-file
  listing (`--stat`, `--numstat`, `--name-only`, `--name-status`, `--summary`, `--compact-summary`, `--raw`; not
  `--shortstat` or `--no-patch`), `git show` (always), a `git diff`
  with patches, `git blame` (always), `gh pr diff`, `gh pr view` and `gh issue view` without `--json`
  (they print bodies and comments), `gh repo view` without `--json` and
  `gh run view --log|--log-failed` need `| head -n N` (N at most 200) at the end of the command, directly after them;
  `git diff` may use a summary flag instead (`--stat`, `--name-only`, `--name-status`, `--shortstat`,
  `--numstat`). `gh ... --json` takes only an allow-list of small fields per command (no `body`, `comments`, `reviews`,
  `latestReviews`, `commits`, `files` or the repo user lists `assignableUsers` and `mentionableUsers`; the short
  `author`, `assignees` and `mergedBy` fields are allowed; a refused field is named, and the text view with `| head -n N` reads
  bodies and comments); piped JSON is one line, so head would not bound it, and `--json` with `--comments` is refused.
- Second layer: the bridge runs `delegate-gate.sh` first in the main agent's bash chain (its write and test-run
  denial, shared with Claude Code). It is skipped for subagents and while the delegate gate is off, because it reads a
  payload without `agent_id` as the main session. The rest of the bash chain runs as for any agent.
- Residual, accepted (same as in Claude Code): a repo config planted in the session's own folder (`core.fsmonitor`,
  `diff.external`, a textconv driver) can still make `git status` or `git diff` run a helper. `git -C` is refused for
  that reason, so a repo elsewhere cannot be pointed at.
- Residual, accepted: these allowed commands have no output limit, and a large repo or directory can print a lot: `ls`,
  `git status`, `git branch` and `git tag` list forms, `git remote`, `git worktree list`, `git stash list`, `git diff`
  with a summary flag, `gh pr diff --name-only`, `gh pr list|status|checks`, `gh issue list`, `gh run list` and
  `gh run view` without `--log`, `gh --json` with `statusCheckRollup` or `jobs`, and `git log -n N --format` with `%b` or
  `%B` (the count bounds commits, not lines). They are not given a `head` requirement, which would break everyday
  `git status` and `ls`.
- Residual, accepted: the final `head -n N` limits lines, not bytes, so a file with very long lines can still print a
  lot. `git status` and `git diff` may refresh git's own `.git/index` stat cache (and take its lock); no working file or
  history changes. A `~` right after an unquoted `=` or `:` in a word is refused, like a leading `~`; `HEAD~1` stays allowed.
- The off-file name check still runs first, with the gate on and off. With the gate off the main agent has its
  original, unrestricted `bash` back.

The extension sets the active tool list at session start and at every turn start,
and also blocks in a `tool_call` handler as a backstop. If the gate fails internally
the main agent's call is blocked.

Subagents keep their tools (the bridge blocks `eval`, `debug`, `ssh` and the write operations of `github` and `gitlab`, see Hook bridge). As a guard against drift, a subagent `bash`, `eval` or
`tts` call whose input contains `delegate-gate.off` is blocked. For `write`, `edit` and
`ast_edit` only the target paths count (`path`, `paths`, `edits[].rename`, the paths in
patch-style edit text including moves, and a glob that would match the name), so
editing a file that merely mentions `delegate-gate.off`, such as this README or the
gate's own source, is allowed. When a file tool's input has a shape the gate cannot read,
the whole input is searched as before. The main agent's rule is unchanged: it cannot name
the file in any call. A subagent with a shell can still get around the text match
(quote-splitting, variables, globs), so it is a guard, not a guarantee.

Off switches, for use only when the owner asks: a regular file
`~/.omp/agent/delegate-gate.off` (or under `PI_CODING_AGENT_DIR`), valid for 12
hours from its modification time (a file dated more than a minute ahead is ignored),
or the environment variable `OMP_DELEGATE_GATE=off`. A change to the file takes
effect at the next turn; the environment variable is read at start. While the gate
is off the main agent's original tool list is restored. The main agent cannot name
the off file in a file or shell tool call even while the gate is off; you create it
by hand in your own terminal.

Status: unit-tested and load-tested only. The tests cover the decision logic, and
omp started under a scratch home loaded the extension without an error. That the
model's tool list really shrinks and that blocks fire in a logged-in session has not
been run live.

## Hook bridge

`omp/extensions/claude-hook-bridge/` runs the Claude hook scripts on omp tool calls (and, in the
lifecycle section below, on end of turn, prompts, session and subagent start and hand-back). In
orchestrator mode the main agent's bash is limited to quick read-only commands (see Orchestrator mode), so the bash
gates matter most for subagents; they run for the main agent's commands too, and the file, read,
task and MCP gates below also cover the main agent. For each call it sends the script a
Claude-style PreToolUse payload (the session's working directory, session id, plus the agent id
and name for a subagent) and runs only the scripts registered for that tool, in this order, the
first block winning and later scripts not running. They are the scripts under `claude/local-hooks`
and `claude/hooks`; needs `bash`, `python3`, `jq` and `git` on PATH.

When active (not `OMP_HOOK_BRIDGE=off`), the bridge sets `globalThis[Symbol.for("dfwsc.omp.gate-owner")] = { owner: "global-bridge", version: 1 }`. A per-repo gate install checks that marker at event time and defers to the global bridge, so its gates do not run twice.

| omp tool | Scripts (in order) | What the bridge sends |
|----------|--------------------|-----------------------|
| `bash` | `delegate-gate.sh` (main agent only, while the delegate gate is on), `git-guard.sh`, `commit-gate.sh`, `pr-gate.sh`, `checks-gate.sh`, `public-repo-text-gate.sh`, `worktree-gate.sh`, `no-agent-mention.py`, `merge-gate.sh`, `no-google-url-redirect.sh` | `Bash` with `command` |
| `write`, `edit`, `ast_edit` | `worktree-gate.sh`, `merge-gate.sh` | one `Write`/`Edit` payload per target path, `file_path` only (no content) |
| `bash` running `apply_patch` (heredoc or quoted patch) | the same two, after the bash chain | one `Edit` payload per patched path (omp sends such a patch to its `apply_patch` tool with no tool_call of its own, `tools/bash.ts`); a patch the bridge cannot parse is blocked |
| `lsp` renaming (`rename`, `rename_file`) or applying code actions (`code_actions` with `apply: true`) | the same two | `Edit` payloads for the file, a `rename_file` destination and the session directory as the project root (the files the edits reach are not known up front); every other action, and `apply: false`, runs no script |
| `read` | `read-size-gate.sh` | `Read` with `file_path` and, for a bounded line range, `limit` |
| `task` | `require-acceptance-criteria.sh` | one `Task` payload per subagent, `prompt` and `subagent_type` |
| MCP `*execute_sql`, `*apply_migration` | `shared-db-write-gate.sh` | the tool's own arguments, under the Claude name `mcp__<server>__<tool>` |
| MCP tools with `send`, `reply`, `forward` or `draft` in the name | `no-google-url-redirect.sh` | the tool's own arguments |
| `eval`, `debug`, `ssh`; `github` and `gitlab` with any operation not on the read list | none: blocked for every agent | the reason tells the agent to use `bash` (`git`, `gh`), where the gates run |

`ast_edit` takes a list in one string as well (`paths: ["a.ts;b.ts"]`): the same splits, plus brace
alternatives (`{a,b}`), are expanded and every part is judged. `write` and `edit` take one literal path.

Blocked outright, for the main agent and every subagent (`SHELL_TOOLS` and `READ_OPS` in `plan.ts`), because
their calls never reach the bash gates (git-guard, commit-gate, checks-gate, pr-gate, merge-gate, public-text gate):
`eval` (Python/JS cells; `general-purpose` and omp's bundled `task` worker get it), `debug` (`launch` starts any
program) and `ssh` (remote commands; only present when hosts are configured), `vibe_spawn` and `vibe_send` (vibe mode only; they start and steer separate worker sessions, and whether a worker loads this extension is unconfirmed), and the `github` and `gitlab` tools
unless the `op` is a read operation. `github` reads allowed: `repo_view`, `file_read`, `search_issues`, `search_prs`,
`search_code`, `search_commits`, `search_repos`, `run_watch`. `gitlab` reads allowed: `repo_view`, `file_read`,
`issue_view`, `mr_discussions`, `pipeline_list`, `pipeline_view`, `pipeline_watch`, `job_log`, `search_mrs`,
`search_issues`, `search_code`, `search_commits`, `search_projects`. Everything else is blocked, so `pr_create`,
`pr_update`, `pr_checkout`, `pr_push`, `mr_create`, `mr_update`, `mr_checkout`, `mr_push`, `mr_note`,
`mr_discussion_resolve`, `job_retry`, `ci_lint`, an operation a later omp adds and a call with no readable `op` are
refused with a reason that points to `git`/`gh` through `bash`. Neither tool has a merge operation in omp 19.6.0
(`GITHUB_OPS` in `tools/gh.ts` and `GITLAB_OPS` in `tools/gl.ts`), and `gh pr merge` from `bash` still meets the merge
gate. The recovery switch `OMP_HOOK_BRIDGE=off` lifts these blocks too. The tool names and operations are read from the
omp 19.6.0 binary; a new omp may add tools (check `omp --help`, "Built-in Tools"). Mounted commands: with `tools.commands` on (omp's default) and `bash` active, discoverable tools (`github`, `gitlab`,
`security_scan`, MCP tools) are typed into bash as commands instead of being top-level tools. Checked live in omp 19.6.0
(isolated agent dir, fake model, fake MCP server): omp still fires a `tool_call` for the inner tool, named after it
(`github` with `{op: "pr_push"}`, `mcp__<server>_execute_sql` with `{query}`), so the blocks above and the SQL and mail
gates apply to mounted commands too, and a block comes back as the command's output. The bash call itself is judged as
bash as well. Not blocked: `security_scan` (off unless `security.enabled`; it runs omp's own model-driven scans and
optional Codex cloud operations, so it can spend model tokens but does not touch git or the shell), `vibe_wait`,
`vibe_kill`, `vibe_list`, `browser` and
`computer` (helpers inside `eval`, so reachable only through it), `tts`, `generate_image`, `manage_skill`, `memory_edit`
and the other tools that write to omp's own stores, not to git, GitHub or the shell. `grep` and `ast_grep` have the
filename-only credential guard described below; other tools (glob, todo, ...) pass with no script run. The scripts are
unchanged; the delegate gate has its own omp port (`delegate-gate/`) and is not bridged.

`merge-gate.sh` also refuses a write to anything in the live `~/.omp/agent/extensions/` tree, including a new extension folder next to `claude-hook-bridge/` and `delegate-gate/` (by the `~/.omp` path, a symlink alias, a `..` after a symlink or the primary checkout's real path, for the file tools and the shell, including glued redirects and `bash -c`, `eval` and `sudo` wrappers; a `.md` or `.txt` file straight under it is allowed). Not covered: `curl -o`, `wget -O`, `patch`, `git apply`, `tar -x`, `find -exec`, interpreters, so a session cannot edit its own gates in place; make the change in a worktree, and it goes live when merged and pulled in the primary checkout.

How omp's arguments map (from `omp://tools/*.md` and the omp source; v19.6.0):

- File tools. `write` takes `path`; `edit` takes `path` (replace and patch modes), `edits[].rename`,
  or a text `input` whose `[PATH#TAG]`, `@@:open`, `*** Add|Update|Delete File:`, `*** Move to:`,
  `MV` and `# path` headers name every file; omp also adds derived `path` and `paths` fields to the
  event. `ast_edit` takes `paths` (files, directories, globs). Every target of the call is judged, one
  script run per path, so a call naming several files is blocked when any one of them is. Relative
  paths resolve against the session working directory; `~`, `@~`, `file://`, a stray leading colon
  and a copied `[path#TAG]` wrapper are expanded the way omp does before the script sees the path.
  Internal URLs (`local://`, `agent://`, `omp://`, ...) are not files on disk and are skipped; a call
  whose targets are all internal runs no script. A call naming no readable target is blocked.
- `read` takes one `path` with the line range inline (`file:10-60`, `file:100+50`, `file:-40`,
  comma lists, `:raw`). The bridge peels the selector off (a file whose real name ends in
  selector-like text wins, as in omp) and turns a bounded range into the `limit` the Claude gate
  understands (ranges sum up; open-ended, a bare line number and no range mean no limit, so a large
  file is blocked). `offset` and `limit` are accepted and translated as omp does (`tools/read.ts`
  `translateReadRangeArguments`): both give a bounded range, a negative `offset` alone is a tail,
  `offset` alone is open-ended and unreadable values count as unbounded. Any other extra argument
  (`start_line`, `range`, ...) is blocked with a note to put the range in `path`. A `path` that is a
  list in one string (`a;b`, `a, b`, `a b`) is split by omp when no file has that literal name
  (`splitDelimitedPathEntry`), so every part of every split is judged, each with its own selector; a
  literal that exists is judged whole. Internal and web URLs are not judged. An
  archive member, SQLite selector or JSON query on a large file is judged by the file part only
  when it resolves to a regular file; otherwise the script allows it.
- `task` takes either one task (`agent`, and `task` or `steps`) or a batch (`context`, `tasks[]`).
  A batch requires non-empty shared `context`; omitted, empty, or whitespace-only `context` is rejected.
  Each item must name its own agent; a batch-level `agent` or an agent filled by OMP's default
  does not count. The bridge checks the whole batch before dispatch and sends one acceptance-criteria
  payload per item (shared `context` plus the item's brief). Existing exemptions still apply by exact agent name.
- MCP tools. omp names them `mcp__<server>_<tool>` (single underscore; the model may also emit
  Claude's `mcp__<server>__<tool>`, which the bridge reads too). The SQL gate matches on the name
  ending in `execute_sql` or `apply_migration` and sees the name rewritten to Claude's spelling,
  which its script needs. omp shortens names over 64 characters with a hash; names of 60 or more
  characters are searched for the tool words instead. MCP arguments that are not an object are blocked.
- Subagent calls carry `agent_id`, so the Claude read-size and task acceptance-criteria scripts skip
  them. The native OMP task-routing guard still applies to any `task` call the bridge receives.

### Turning the git guard bypass off (`/git-guard`)

`omp/extensions/git-guard/` controls the existing Claude git-guard escape hatch without changing the hook or its
off-file contract:

- `/git-guard off` creates `~/.claude/git-guard.off` (or `CLAUDE_GIT_GUARD_OFF_FILE`) with an mtime that makes
  the existing 12-hour hook TTL expire one hour from invocation. This shared off-file bypass affects both
  `git-guard.sh` and `commit-gate.sh`. `/git-guard on` removes it. When `CLAUDE_GIT_GUARD=off` is set,
  the environment bypass is permanent and does not expire; unset the variable to restore protections.
- `/git-guard` and `/git-guard status` report whether the bypass is on and its remaining time,
  with equivalent output. They also report an active `CLAUDE_GIT_GUARD=off` environment bypass.
  Remaining time keeps hour and minute precision; expiry is clock-based,
  no timer runs, and an expired file is simply ignored by the existing hook. Invalid arguments print usage and make
  no change. Notifications use omp's UI when available and stderr otherwise.

The extension is discovered with the other native omp extensions once the configuration link is refreshed.

### Native task-routing guard
OMP uses the discoverable agent definition or `task.agentModelOverrides`, not a
per-call `model`. Leave `model` out; this guard does not enable or validate
`task.perCallModel`. It reads effective `modelRoles` from the current session,
including active preset values and edits, and blocks any missing or circular
role in the configured candidate list. It does not read the repository seed as
runtime configuration.

Only concrete candidates are recognized as small: Claude Haiku, `gpt-6-luna` and `gpt-5.6-luna` (bare, `openai-codex/` or `opencode-go/`), `opencode-go/deepseek-v4.1-flash`, and any `opencode-go/<id>-free` model whose id has no `contributor` (those prompts are used for training). A role name never counts, only the model it maps to.
If any configured candidate is higher-tier or unclassified, or the agent
inherits the session model, add an unfenced `Model reason:` line with at least
four words explaining why a small agent is insufficient. A placeholder or model
name alone does not count. The line can be in the item's brief or the shared
batch context. For example: `Model reason: Reconcile competing constraints across three subsystems.`

A refused `task` call lists every problem it has in one message (the `tasks[]`/`context` shape, `task` versus `steps`, a per-call `model`, a missing `Model reason:`), and a missing reason comes with the line to add: `Model reason: <why a small agent cannot do this>`. The bridge never fills in a reason. `APPEND_SYSTEM.md` carries a valid `executor` example (reason and `Done when:` on their own lines) that a test runs through the real validators.

The guard checks configured routing, not provider availability, final model selection,
later routing hooks, or retries. OMP still runs native preflight. The bridge can see
discovered agent definitions and current-branch model tags; host-only agent definitions
or tags inherited only in memory may not be visible to it.

How a result maps: a `deny` is a block with the script's reason; exit code 2 blocks
with its stderr; the old top-level `decision: "block"` counts as deny; an `ask`
also blocks, because omp cannot ask, with a note that you must run or approve the
command yourself. Extra context a script returns is passed on. A script that
starts and then crashes, exits with a code other than 0 or 2, prints unparsable output, or
times out (10 seconds,
which kills the script's whole process group) allows the call with a warning, as
Claude Code does. A script that prints more than 1,000,000 bytes on stdout or on
stderr is killed and treated the same way (allowed with a warning).

A broken install blocks instead: if any bridged script cannot be found or cannot be
started (a spawn error), the scripts folder is missing, the working directory does not exist, the session working
directory is not a non-empty string, a bash call has no non-empty string
`command`, or `bash`, `jq` or `python3` cannot be found on the PATH the scripts get (several
scripts exit 0 without `jq` or `python3`, which would allow everything), the shell command is blocked and the reason names the problem (and
`OMP_HOOK_BRIDGE_CLAUDE_DIR`, which is authoritative when set: an invalid or empty
directory fails closed instead of falling back. With no explicit override, lookup checks
`$PI_CODING_AGENT_DIR/dfwsc-hooks` first, then `~/.omp/agent/dfwsc-hooks`, and finally
the bridge's linked Claude assets. The bare PI agent root is never considered, so OMP's
native `hooks` or `local-hooks` cannot capture these calls. A
failure inside the bridge's own code also blocks the call, because shell work happens
in subagents and failing open would silently switch every git gate off.

The whole chain shares one 25-second deadline, below omp's own 30-second limit on a
tool-call handler (`extensionHandlers.toolCallTimeoutMs`), after which omp blocks with
"Extension timed out" and leaves the scripts running. When the deadline is reached the
running script's process group is killed, no later script starts, and the command is
blocked with a reason naming the script. The 10-second per-script timeout above still
applies below that, so a script that times out on its own is allowed with a warning.

Recovery switch: start omp with `OMP_HOOK_BRIDGE=off` in its environment. It is read
once when omp starts, shows a notice the first time a shell command runs (also given
to the model's context), and there is deliberately no off file, so an agent cannot
turn it on.

The scripts keep reading their config and off-files under `~/.claude`, so one
off-file (for example `~/.claude/git-guard.off`) switches that gate off for both
Claude Code and omp. The bridge's own recovery switch is the environment variable above.

Not covered in omp: tools that write to omp's own stores (`manage_skill`, `memory_edit`) and the display condenser; the
lifecycle scripts have their own section below. Follow those rules by hand.

### Approving a merge

Once, set `composer.predictions` to false (`/settings`, or `composer:` / `predictions: false` in `~/.omp/agent/config.yml`).
The default is on, and then no approval is recorded: the editor's ghost text could offer the phrase.

Then, for each merge, send this as a whole message in the **main** session of the terminal UI:

```text
merge OWNER/REPO#N <first 7 or more characters of the head commit>
```

A subagent can then run `gh pr merge N --repo OWNER/REPO --squash --match-head-commit <40 hex>`
(or `--merge`, `--rebase`). `merge-gate.sh` denies with the exact phrase to type when none fits. It counts for 24 hours,
for that repository, pull request and head, and only in the omp process and session where it was typed: after a restart,
`/new` or a fork, or when the head moves, type it again.

Not recorded: a phrase inside a longer message, with an image, from RPC, ACP, print mode, an extension or a subagent, or
in an omp started with `OMPCODE` or `CLAUDECODE` set (as in an agent's shell). A message pulled back from the queue, never
sent or rewound out with `/tree` does not count.

If omp says one of those variables is set and you started it yourself, your terminal or its tmux or herdr server
inherited it: start omp from a fresh terminal, or run `env -u CLAUDECODE -u OMPCODE omp`.

**Worker threads.** From 9 subagents running at once, omp starts further ones on worker threads, which load their own
copy of the bridge and see no approval. Their merge is denied with that reason. The approval stays valid and typing it
again does not help: run the merge from a subagent while fewer than 9 are running.

How it works: a Claude session transcript proves who typed a turn, an omp session file does not. So `approvals.ts` keeps
the phrase in memory from omp's `input` event and, on a bash call, sends it to `merge-gate.sh` alone as `host_approvals`,
only while that message is on the main session's current branch. The gate reads the field only when there is no
`transcript_path`, so Claude Code is unaffected.

What this cannot see, so it remains a guard against mistakes and casual self-approval, not a barrier:

- keystrokes that another program types into the terminal;
- an omp that an agent starts in a way that does not carry the two variables;
- code loaded into omp: another extension can rewrite a typed message or reach the gate's input;
- a ghost-text prediction already on screen when predictions are switched off.

Who could call `eval` (read from the omp source, not run live). A subagent's `tools:` line is an
allowlist (`tools/registry.ts`, `requestedTools`): `general-purpose` has no `tools:` line and omp's bundled `task`
worker has no list, so both get every tool, `eval`, `debug`, `ssh`, `github` and `gitlab` included; the other
agents list their tools and have none of these. The bridge now blocks those tools for every agent whatever the list says
(above), so an agent with a full tool set cannot skip the bash gates through them.

Timing: the bash chain is nine scripts (ten for the main agent with `delegate-gate.sh`, whose cheap prefilter skips python for a command with no `>`, `tee`, `sed`, `perl`, `awk` or check-like word; timing not re-measured with it). Measured on this machine with a temp repo, a bash call
takes about 80 ms for `ls` and about 230 ms for `git status` (the original seven: about 60 and 220
ms), far below the 25-second deadline. A file call runs two scripts per path, a read one script.

Script reuse: the runner is `runChain` in `run.ts` (steps of script plus payloads, one deadline,
the same failure rules); `buildToolPayload` and `buildEventPayload` in `payload.ts` build a payload and
`scriptsFor` in `manifest.ts` lists the scripts of a kind. `plan.ts` maps tool arguments to payloads. The plan code
imports one function from `delegate-gate/decide.ts` (`textTargets`, the edit-text header parser), so
the two extension folders are installed together, as setup does.

Status: unit-tested, and the blocks of git-guard, require-acceptance-criteria, read-size-gate and worktree-gate
were seen live (see the lifecycle section's status).

## Lifecycle hooks (end of turn, prompt, session and subagent start, hand-back)

`events.ts` in the same extension runs the Claude scripts that are not tool gates. Unlike the gates
above they are advisory: a missing script, a crash, an odd exit code, garbage output, a timeout, a
missing `bash`, `jq` or `python3`, a missing working directory, the 25-second deadline and an error in
the bridge's own code all end in one warning (shown with `ctx.ui.notify`) and the turn or prompt goes on.
Only a script's own verdict counts. The same runner, `runChain`, serves both: its `advisory` option
turns infrastructure failures into warnings, `joinBlocks` runs every script and joins the reasons of all
that block, and `plainContext` reads non-JSON stdout as context (the prompt scripts print plain text).
Pre-tool behaviour is unchanged for ordinary reads and searches. Before native `read`, `grep` and `ast_grep`, the bridge applies a filename-only credential-path guard to both main and subagent calls (including selectors, lists and resolvable symlinks); `.env.example`-style templates remain allowed. Search globs are conservatively denied because they can expand to credential names; for native `grep`, a leading `!` is an exclusion only when its literal path does not exist (existing bang-named paths remain guarded positive scopes); `ast_grep` has no exclusion syntax. With `gitignore: false`, unresolved paths and directory traversal are denied too. Use an ordinary directory or an explicit file for allowed searches. This is not a security isolation boundary: `bash` and `user_bash` are not protected; default `grep`/`ast_grep` directory/no-path searches may still read non-gitignored hidden secret files. Archives and shell-based access remain outside, along with unresolved aliases/expansions, broad scans the boundary cannot resolve and fail-open host/filesystem behaviors.

| Claude hook | Scripts (in order) | omp event | What the bridge sends | What a block or output does | On failure |
|-------------|--------------------|-----------|-----------------------|-----------------------------|------------|
| Stop | `enforce-response-cap.sh`, `completion-gate.sh` | `session_stop`, main session only | `Stop`, `stop_hook_active` (omp's own value), `last_assistant_message` as plain text (the text parts joined, no thinking), no `transcript_path` | Every blocking reason is joined (each names its script) into one `{ continue: true, additionalContext }`: one hidden continuation turn | Turn ends, warning |
| UserPromptSubmit | `reply-cap-prompt.sh`, `clock-reminder.sh`, `completion-gate.sh` | `before_agent_start`, main session, `reason: "prompt"` | `UserPromptSubmit` with `prompt` | Output becomes one message: `customType` `claude-hook-context`, `display: false`, `attribution: "agent"` (hidden, never shown as the person's words). A `systemMessage` is shown to the person as a notice | Prompt goes through, warning |
| SessionStart | `context-docs-start.sh`, `clock-reminder.sh` | the first `before_agent_start` of a session, and the first after `session_clear` | `SessionStart` with `source` `startup` or `clear` | Same message, ahead of the prompt reminders (one handler, one message) | Same |
| SubagentStart | `context-docs-start.sh` | a subagent's first `before_agent_start` | `SubagentStart` with `agent_id`, `agent_type` | Same message | Same |
| SubagentStop, SubagentHandback | `handback-gate.sh` | `turn_end` of a subagent's finished turn (the default: omp gives subagents no `yield` while `task.structured` is off), and `tool_call` of its `yield` (tasks with an `outputSchema`) | `PreToolUse` for `SubagentHandback`, `tool_input.message` = the report (the turn's text, or the yield's `data` text) | A sent-back report starts one more turn through a hidden follow-up message (`pi.sendMessage`, `deliverAs: "followUp"`, `triggerTurn`) carrying the script's reason; a sent-back yield is refused with it. The subagent fixes the report and ends again | Report goes through, warning |

Details that matter:

- No endless loops. A Stop block asks omp for a continuation with `continue: true`, never `decision: "block"`:
  omp caps `continue` continuations at 8 per chain (`SESSION_STOP_CONTINUATION_CAP`) and does not cap a
  block. The scripts' own single retry is the real limit: `enforce-response-cap` and `completion-gate` stay silent when `stop_hook_active` is true. The bridge adds a hard guard: it
  passes `stop_hook_active` through truthfully, and if a script blocks anyway while it is true the block is
  dropped with a warning, so one failed check continues the session once and never twice.
- omp does not emit `session_stop` for an aborted turn, while a background job, child agent or queued
  message will resume the run, or for subagents. It does emit it after an errored turn, so the bridge skips a
  last message whose `stopReason` is not `stop` (error, aborted, length) or that is missing.
- Reply cap: main session only (omp emits no `session_stop` for a subagent and the bridge also skips one;
  `agent_id` and `agent_type` are set for subagents only, since scripts treat `agent_id` as "not the main
  session"). Approvals ("go long", "limit off", "limit on") work because every event sends the session
  manager's `getSessionId()`; `session_stop`'s own `session_id` can be a provider session id, so it is not
  used. The scripts' state (`reply-cap-approval-<id>`, the completion gate's baseline, hand-back counts, hint
  markers) sits under `${XDG_CACHE_HOME:-~/.cache}/claude-hooks`, shared with live Claude sessions.
- `transcript_path` is omitted everywhere: omp's session file is not Claude's transcript format. The reply
  cap and completion gate read `last_assistant_message` first; the completion gate then cannot tell which
  tools a turn used and judges by changed files alone (as it does for a payload with no transcript).
- Context docs and the clock reminders arrive once per session (tracked by session id) and again after
  `session_clear`; a new or resumed session id counts as a new start. After a compaction they are not
  repeated. A session counts as started only when its start scripts ran without a warning; otherwise the
  next prompt tries again, up to 3 times, then gives up for that session. The start and prompt scripts run
  as two chains inside one event, so a prompt-script warning never repeats the start context.
- Warnings use `ctx.ui.notify`. With no UI (print or RPC mode, `hasUI` false) the main session's warnings go
  to stderr, leaving stdout (print and JSON output) alone; a subagent never writes there, because it runs
  inside its parent's terminal with `hasUI` false.
- The subagent start text of `context-docs-start.sh` ends with a "Tool card" written for Claude Code (tool
  names with capitals, Monitor, ToolSearch, sleep limits); omp's tools are lower case and differ, so the
  bridge cuts that block off and keeps the rest (context docs, acceptance rule, hand-back length).
- The hand-back script keeps its send-back count per `agent_id`, in a file shared across sessions, and omp's
  ids (`0-Explore`) repeat, so the bridge sends `<session id>-<agent id>` as `agent_id` for that check
  (nothing else reads the bare id).
- A subagent's yield is judged only when it is terminal (no array `type`), carries no `error`, and has
  report text: a string `data`, or the string values of an object `data` joined in order (`data` is a free-form
  object unless the task has an output schema). A string that parses to an object or array is unwrapped first:
  omp 19.6.0 with Anthropic sends `data` as a JSON-encoded string, whose newlines are escapes on one line, so the
  raw string made the script report a missing "Acceptance check" section for a good report (live, session
  r6/r10). Structured results with no text are not judged. The script sends a report back twice at most per
  subagent, then lets it through; a pass is recorded as `passed`, so a later report from the same agent id starts
  a fresh count (the script's own design, left alone).
- Default config, no `yield`. With `task.structured` off (omp's default; the setting `task.structured: true` alone
  did not add `yield` live, only a task item with `outputSchema` did) a subagent ends with a plain final
  assistant message that goes to the parent unjudged. The bridge handles `turn_end` of a subagent: a turn with
  `stopReason` `stop`, text and no tool call or tool result is sent to handback-gate, and a refusal is sent back
  as a hidden follow-up message with `triggerTurn`, which starts one more turn in the same subagent session.
  omp's docs name no event that holds a finished subagent, so this was settled live: the executor waits for the
  continuation and returns the corrected message to the parent (session r11). The script's cap of two and a
  bridge cap of two per subagent end it; an aborted or errored turn, a turn with tool calls, a main session and
  any failure are skipped or let through with a warning.
- A long report (`report-overflow.ts`, omp only; Claude Code still sends it back). **This changes what the main
  session sees.** When `handback-gate.sh` faults a report for length and nothing else, the full text is saved to
  `${XDG_STATE_HOME:-~/.local/state}/dfwsc-handback/s-<session>/report-*.md` (folders 0700, files 0600, outside any
  repository) and a copy within the limit goes on. The copy is whole pieces of the original, picked by position and
  never by wording: a first line saying a hook shortened it, with the size, path and the read call for what is left
  out; the start of the report up to a line boundary; one marker with the left-out line range, count and headings,
  saying that part was NOT checked for problems and must be read before the work is called done; and everything from
  the evidence section (the first `Acceptance check` or `Context docs:` line) to the end, unchanged. Bad news in the
  middle of a report is therefore in the left-out part: the copy does not carry it over.
  - Sent back as before when that does not fit or there is no evidence section, when the text matches a secret
    pattern (the commit gate's list, `.dfwsc/hooks/lib/gates/secrets.mjs`, a bearer token, a URL password or a JWT;
    if the lists cannot be loaded nothing is saved), when omp's `read` would call the file binary (a NUL or bad UTF-8
    in its first 8192 bytes), when a line imitates the hook's own markers, when saving fails, or when a `yield`'s `data` holds more than one string. After two
    send-backs a long report passes whole, as before. A report that is long and also fails another check is told
    about that check only, while a short copy looks possible.
  - The script judges each report once, on the original; the copy is not judged. When it is delivered, the original
    is run once more with no length limit so the script records the pass and resets its send-back count.
  - A `yield`'s `data` is replaced in `tool_call`; a plain final message in `assistant_message`, before omp keeps it
    (`turn_end` then uses the verdict already given).
  - The original: after a `yield`, omp's session file still holds it in the tool call. After a plain final message
    omp keeps only the short copy, so the saved file is the only full one.
  - Files older than 14 days are removed the next time one is saved.
  - The marker says when a left-out line is over 768 bytes (`read PATH:raw:N-N` reads it uncut, up to 50 KB) and
    when one read cannot return the whole range. These are omp 19.8.15's defaults; a lowered
    `tools.outputMaxColumns` cuts more than the marker says. Not run with a real model.
- A Stop continuation is not a prompt. omp feeds the continuation text back to `before_agent_start` as the
  prompt; the Stop handler remembers the exact text it returned and the next prompt of that session equal to it
  (once) skips the prompt scripts, so the reminders are not repeated and the completion-gate baseline the Stop
  check wrote is not rewritten. Start context still comes when due; any other prompt, including text that only
  contains the bridge's, runs the scripts.
- `OMP_HOOK_BRIDGE=off` switches these off with the tool gates; `~/.claude` off-files (for example
  `completion-gate.off`, `acceptance-gate.off`) keep working. Each event has one 25-second deadline under
  omp's 30-second handler limit; each script also keeps the 10-second limit.

Evidence for the choices (omp v19.6.0 source, `session/agent-session.ts`, `extensibility/`):

- Subagent hand-back. omp has no SubagentStop event. `session_stop` is emitted only when the session is not a
  subagent (`#agentKind === "sub"` returns early), and a subagent ends its run by calling `yield` (its
  schema is `{ data, error, type }`), so the `tool_call` for `yield` is the last point where the subagent can
  still fix its report. The parent's `task` tool_result is too late: the subagent has finished.
Left out on purpose:

| Script | Reason |
|--------|--------|
| `auto-ask-work.sh`, `sync-memory.sh` | Claude-session tooling (they live in `~/.claude-personal`, not in this repo). |
| `craft-stack-update-check.sh` | Checks a Claude plugin that omp does not have. |
| `message-display-cap.sh` | It rewrites what the person sees while the original stays in the transcript, working on streamed batches (`delta`, `index`, `final`). omp's closest hook, `assistant_message`, replaces a finalized message in history, persistence and the next provider request, and does not retract streamed text, so it would change what the model sees and still show the original while streaming. Not the same behaviour. (The script itself makes no model call.) |
| `require-agent-model.sh` | OMP uses the native task-routing guard above instead of requiring a per-call model. |
| `delegate-reminder.sh` | Its text tells the model to use the Agent tool, set a model per call (omp's `task` refuses a per-call model while `task.perCallModel` is off) and run pr-wait in Bash; omp's `APPEND_SYSTEM.md` already carries the delegation rule. |
| `delegate-gate.sh` (Claude) | Replaced by omp's own `delegate-gate` extension. |
| `hook-router.sh` | See above: no domain hook for the bridged events. |

Timing, measured with the real scripts in a temp repo (median of 9, this machine, a turn with no changes): about
65 ms for a session's first prompt (start scripts plus prompt scripts), 48 ms for a later prompt and 58 ms at turn end.
A turn end with changed files adds the completion gate's git scan (about 0.2 s in the tests).

Status: unit-tested with the real scripts through the registered handlers, and run live in print mode
(`--mode json` and `text`) on an Anthropic login, haiku only, 13 runs. Confirmed live: the extensions load with
nothing on stderr; the hidden context message arrives once, `display: false`, agent-attributed; git-guard,
require-acceptance-criteria, read-size-gate (main blocked, ranged read and subagents pass) and worktree-gate block
with the reason reaching the model; the main session's tool list had no bash, edit-by-shell or eval (before the read-only bash was added); `session_stop`
fires in print mode, an over-cap reply continues once and "go long" does not; the completion gate continues once;
a subagent's `agent_type` is its agent file name (`executor`, `task` for the default agent) and `agent_id` its task
label; a warning goes to stderr and stdout stays clean; a plain subagent report with a bare `met` is sent back and the
corrected one reaches the parent, a good one is accepted at the first try; after a Stop continuation the prompt
scripts do not run again; a `yield` with JSON-string `data` and a good report is accepted. Not covered: a
subagent's `yield` object-form `data` (the model always sent a string), `--mode rpc`, the interactive UI, a
subagent that is revived after it finished, and `report_issue` (below).

`report_issue` is in the main session's tool list but not in the delegate gate's list, so the gate blocks a call. It
is omp's Auto-QA tool: a report is pushed to `dev.autoqaPush.endpoint` (`https://qa.omp.sh/v1/grievances`) when
`dev.autoqa` is on and `dev.autoqaConsent` is granted (it reads `unset` here). It can send data off this machine,
so it stays blocked; the block was not exercised live.

## Free-model watch

OpenCode Go changes which models are free. `extensions/free-model-watch/` watches that list so the small workers
(`sub-small`) can use a free model on terms you accept. A zero price says nothing about data use, so each free chat
model is classified from the Go docs privacy notes (and the public list's `training` flag): `no-training`, `trains`
(any "contributor" model, or docs that say prompts train or improve the model), or `unknown` (anything missing,
unclear or contradictory; never treated as no-training).

- **Runs at session start.** The extension (main session only, never in subagents) shows one line from the saved
  state when there is unseen news (a new no-training free model, or the current `sub-small` model gone, no longer
  free or with changed terms), then, if the last successful check is more than 6 hours old, runs the check in the
  omp process, asynchronously (not a child process: a packaged omp has no separate node, so a child started from
  `process.execPath` would be another omp). Startup never waits for it; if it finishes during the session and finds news, the
  line is shown then. Several sessions starting together run one check (lock file, recovered when stale); the check
  has a 30 second overall timeout; after a failure the next try waits 30 minutes. Failures are silent in the
  session and recorded in the state file (a failed check in `state.json`, a crashed check or handler in
  `extension-error.json`); `cli.mjs status` shows both. The line is a UI notification: it appears in an interactive session (checked in tmux) and is not shown in `omp -p` print mode, where the check still runs and the news stays unseen for the next
  interactive session. It goes live when this branch is merged (the
  `extensions` folder is linked into `~/.omp/agent`); there is no timer to install.
  Set `freeModelWatch.onEveryStart: true` to refresh the saved catalog on every main-session start, even when it is recent:
  ```yaml
  freeModelWatch:
    onEveryStart: true
    # Optional; defaults to false. Change to true to allow contributor/training models.
    allowTrains: false
  ```
  **Attaching from the paid fallback (`attachWhenFree`, default `false`).** The refresh above only moves `sub-small`
  off another OpenCode Go model, so a top-level `sub-small` on Claude Haiku stays there. To have every start look for
  a free model and attach it:
  ```yaml
  freeModelWatch:
    onEveryStart: true
    attachWhenFree: true
  ```
  After a successful check, a top-level `modelRoles.sub-small` of `anthropic/claude-haiku-5-5` (with or without an
  effort suffix, kept if the new model lists it) becomes the first eligible free model, under the same eligibility,
  ordering, lock, backup and notice; `allowTrains` applies unchanged. Presets and any other model in `sub-small` are
  left alone, and nothing is attached with `autoSwitch: false` or when the config has no `task:` and
  `retry.fallbackChains:` blocks (the new model would have no Haiku fallback). The new model's chain ends in Haiku
  and the small-agent overrides keep `@claude-small` last. The hook does not remap spawns after an
  attach, but omp (checked on 19.9.2) reloads config edits into a running session, so open sessions can move to the
  free model right away. A project `.omp/config.yml` or `--config` file that sets `sub-small` still wins after the
  reload. A preset's `use --allow-trains|--allow-unknown` choice does not stop the attach and survives that start, but
  on a later start the existing rule for known-free preset sources can replace it. Nothing is attached when a
  `retry.fallbackChains` entry for a free model is not a one-line `[...]` list (the chain sync would write a duplicate
  key), or when the entries are not indented two spaces under `fallbackChains:` (the result would not be valid YAML).
  If the attached model later stops being free, the next eligible one replaces it. With none, `sub-small` still
  names the old model: its chain is Haiku only and the five small-agent overrides become `@claude-small`, but the
  role itself is not put back on Haiku, so anything else that names `@sub-small` still tries that model first.

  The refresh remains asynchronous and never blocks the first prompt. Only free chat models marked tool-capable and non-deprecated
  with known terms are eligible, with `no-training` preferred; unknown terms, paid, non-chat, deprecated and non-tool models remain
  excluded unless `allowTrains: true` explicitly admits contributor models. Each eligible model is retained in the deterministic
  fallback walk before Claude Haiku. `onEveryStart` manages only free `sub-small` sources (including presets), never `default`;
  paid or never-known-free choices remain preserved (the one exception is `attachWhenFree`, above). A same-session `before_subagent_spawn` event remaps the old OpenCode Go
  first pattern while preserving later free-pool and Haiku fallback patterns. Failed, empty, or legacy-metadata refreshes leave
  the last good configuration unchanged.
- **Sources, no credential.** `https://opencode.ai/zen/go/v1/models` (prices, type, `go.training`) and
  `https://opencode.ai/docs/go/` (privacy notes), fetched with a generic User-Agent. The page text is parsed as data.
- **State** in `~/.local/state/omp-free-models/` (`state.json`, `seen.json`, `backups/`), written atomically. A failed
  fetch or parse keeps the last good state. The first run is a baseline (no "new" news).

- **Automatic switch of `sub-small` and `default`.** At session start (from the saved list) and again when the background check
  finishes, a model counts as gone only when there is positive evidence it was free (its id ends in `-free`, or the
  saved state recorded it free earlier) and it was missing from two successful checks in a row. A paid model, or one
  with no such history, is never moved. The state file keeps `everFree` (ids seen free) and `missing` (consecutive
  missing checks per id, plus `countedAt`); old state files without them still load. Two checks less than one hour apart
  count as one (`cli.mjs check` run twice by hand cannot fake the second check; the 6-hour background check always
  counts). A failed, empty or unparsable check neither counts nor
  resets the count; the model reappearing clears it. The low tier is meant to stay on a working free model, so
  `sub-small` and `default` move wherever they hold that exact gone model, at the top level and in presets, in one
  write, to the first free model (ids sorted) whose terms are `no-training` (never `trains`, `unknown`, paid or
  another provider), through the same code as `use`: config backed up to
  `~/.local/state/omp-free-models/backups/`, re-read just before an atomic write, the old model's one-line fallback
  chain copied. A preset holding a gone model triggers the switch even when the top level does not. Values on any other
  model, and every other role, stay byte for byte. A `:level` suffix such as `:high` is kept when the new model lists
  that level, else dropped and the notice says so. The session shows `<roles> switched <from> -> <to>`, the presets
  changed and any note. Two sessions starting together: a lock (`switch.lock` in the state folder, recovered when its
  owner is dead or it is older than 2 minutes) lets one switch, make one backup and show one notice; a session that
  cannot get the lock skips quietly. With no usable free model, or no saved list yet, nothing is written and the
  existing warning stands (the fallback chain covers requests). Opt out with a top-level block in
  `~/.omp/agent/config.yml`: `freeModelWatch:` then `  autoSwitch: false` (also `"false"`, `no`, `off`; default on).

Manual commands (`F=~/.omp/agent/extensions/free-model-watch/cli.mjs`):

```sh
node $F check              # force a check now and list the free models
node $F status             # show the saved state
node $F use <model>        # switch sub-small by hand; refuses trains/unknown unless --allow-trains / --allow-unknown
```

`use` changes only `sub-small` roles that currently point at an `opencode-go/` model (top level and in presets),
gives the new model the old one's one-line `retry.fallbackChains` entry, backs the config up to
`~/.local/state/omp-free-models/backups/`, re-reads the file just before writing, and keeps all other lines and comments.
It only accepts a model in the saved free list. A `:level` suffix on the old value (`opencode-go/x:high`) is kept
when the new model's list entry names that level, otherwise it is dropped and `use` says so.

Fetched text is data: a model id must be letters, digits, `.`, `_` or `-` (starting with a letter or digit, at
most 81 characters). An invalid id is dropped without affecting the others; if none is valid the fetch counts as
failed. Ids in the saved state are checked again on load and in `use`, and control characters are stripped from
anything printed. News is marked seen only after the notice was shown. Known limits: a truncated but non-empty
list would report the missing models as gone or paid, and if the docs page repeats a display name the last entry wins.

Tests: `test/free-model-watch.test.mjs` (fixtures, no network).

## Tests

From the repo root (Node with TypeScript type stripping, Node 24 here):

```sh
node --test ai-code-agents/omp/test/*.test.mjs
```
