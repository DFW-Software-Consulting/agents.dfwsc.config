# Repository layout

`setup-agent-configs.sh` migrates legacy per-file directories only when each link
resolves to the same named entry under the intended replacement source. It keeps
the originals in a printed sibling `*.legacy.*/links` backup and restores them if
link creation fails. A missing Python 3 leaves existing directories untouched.

Central home for coding-agent configuration, engineering standards and workflow templates. The repository is public: do not commit hostnames, addresses, emails or machine names.

## Top level
- `ai-code-agents/` : per-tool configuration (below).
- `engineering-principles/` : the SOP and the work issue and PR templates.
- `setup-agent-configs.sh` : creates symlinks from a tool's config directory to files in this repository. Targets: claude, claude-personal, opencode, codex, gemini, hermes, all (all does not link gemini). Shared executables for visual plan review are no longer installed.
- OpenCode's `global.opencode.json` takes infrastructure values from environment variables (`{env:SUPABASE_MCP_PROJECT_REF}`, `{env:BRAIN_MCP_URL}`, `{env:SUPABASE_ACCESS_TOKEN}`) instead of literals; `claude/settings.json` uses `<your-project-ref>`-style placeholders in its prose. Real identifiers are never committed; the same goes for the private schema card read by brain-schema-hint. The brain-locate skill (Claude and Codex copies) reads the Brain project reference from the `PROJECT_REFS` line of the private `~/.claude/shared-db-gate.conf` and stops when it is missing.
- `opencode.json`, `README.md` : an OpenCode config file and the repo overview.

## ai-code-agents/
- `claude/` : Claude Code config: `CLAUDE.md`, `settings.json`, `agents/`, `commands/`, `skills/`, `hooks/`, `local-hooks/`, `personal-hooks/`, `claude_desktop_config.json`.
- `opencode/` : `global.opencode.json` (sole model assignment source), `AGENTS.md` (global workflow), `cli.json` (terminal preferences), integration-only `opencode.json`, `agents/`, `commands/`, `skills/`, `plugins/`, `tools/`. Built-in Build is default and runs as a delegation-mode coordinator on `claude-agent/sonnet` (the `delegate-gate` plugin blocks its file writes; the `model-router` plugin picks subagent models by family from `plugins/model-router/routes.json`); built-in Plan remains. Project-required DFWSC review/verification still applies.
- `codex/` : `AGENTS.md`, `config.toml`, `agents/`, `commands/`, `prompts/`, `skills/`.
- `gemini/` : `GEMINI.md`, `agents/`, `commands/`, `skills/`.
- `cline/` : `README.md`, `commands/`, `skills/`.
- `hermes/` : `README.md` and `skills/` only.
- `skills/` : a README on shared skills.
- Each tool directory under `ai-code-agents/` (claude, opencode, codex, gemini, cline, hermes) and `skills/` has a `README.md` with that tool's setup steps; read it before changing the tool's config.

## What the setup script links
- `claude` links `CLAUDE.md` (a short pointer note only; personal global instructions are private and not versioned here), `settings.json`, `agents`, `commands` and `skills` from `ai-code-agents/claude/` into `~/.claude/`.
- `claude-personal` links `agents`, `commands` and `skills` into `~/.claude-personal/`.
- `opencode`, `codex` and `gemini` link their own files into the matching tool directories.
- `hermes` links nothing; it prints the `skills.external_dirs` entry to add.
- The script refuses to replace an existing real directory.
- Claude sessions use the main worktree links described in hooks-shipping.md. OpenCode now uses one canonical checkout for every managed link; setup chooses the checkout it runs from. Do not split its config, agents, commands, or skills across checkouts.
- OpenCode setup links global instructions/preferences, refuses customized regular files, and removes known obsolete shell wrappers/toggles with private backups. Personal Claude authentication/configuration is untouched; the Claude Agent provider selects its personal config directory directly.
- Claude hook directories are not linked by setup. OpenCode does link shared `claude/local-hooks` as `tools/git-hooks`; its local plugins are `safety-guard`, `dfwsc-reviewer-route`, `delegate-gate` and `model-router`, found by directory discovery under `~/.config/opencode/plugins` (the config `plugins` array stays empty). The router's model ids are checked against the captured catalog `opencode/test/fixtures/opencode-models.txt` by `validate-v2-config.mjs`; routing is reactive only (see the OpenCode README). DFWSC preflight, independent reviewer pinning, and verification-stamp gates remain. See the OpenCode README for local MCP helper dependencies.

## Claude directory notes
- `agents/` includes same-named shadows of built-in agents (for example `Explore`, `Plan`, `general-purpose`).
- `skills/` holds one directory per skill, each with a `SKILL.md`. `skills/context-docs/SKILL.md` defines the `docs/context/` convention; `skills/git-verify/SKILL.md` runs `local-hooks/run-checks.sh`.
- `bin/pr-land` : notify-only pull request watch (never merges); `bin/systemd/` holds its sweep service and timer, installed by hand (git-workflow-skills.md).
- `bin/goal-line` prints a filled-in `/goal` text from `skills/pr-converge/templates.md` (`goal-line ship-pr <owner/repo> <pr>`; the other templates take a task, backlog also a check).
- `commands/` holds slash commands. Command headers use `allowed-tools`, which pre-approves tools and does not restrict them (see errors.md).
- `bin/` holds versioned helper scripts that are run by name, not hooks; `bin/pr-wait` waits in the background for a PR's checks (read-only: `gh pr view`, plus plain `gh api` GETs only with `--review`; a check counts as green only when positively recognised, the verdict comes from counts and never from names; skipped, neutral and expected checks count as green by design). Green must hold on two consecutive polls (late-registering workflows). Opt-in `--review coderabbit` also waits for the bot, done for the current head when: a COMMENTED/APPROVED/CHANGES_REQUESTED review by `coderabbitai` on the head (never DISMISSED/PENDING), the bot's check row (exact name `CodeRabbit`, no workflow, includes skipped) is settled, or its summary comment holds the skip marker and the head's 7-char sha (CodeRabbit edits one summary comment in place per PR and keeps the marker, so the marker alone proves nothing; checked on craft-stack PRs 16 and 17). Comments are read only when checks have settled, with `since`, capped at `PR_WAIT_COMMENT_PAGES`. After `PR_WAIT_REVIEW_GRACE_SECS` (300) from the head's push (earliest check-suite `created_at`, retried while the lookup fails) with nothing for the head it stops waiting: `review=absent` (bot never seen) or `review=absent-for-head`. Each gh call is bounded by `PR_WAIT_CALL_SECS` (60) and the overall timeout; transient gh errors (rate limits honouring Retry-After, 5xx, network) back off (doubling, cap `PR_WAIT_BACKOFF_MAX_SECS`) and give up after `PR_WAIT_OUTAGE_SECS` (600) with three or more in a row; auth (whole `HTTP 401`, a non-rate-limit 403, `gh auth login`), `HTTP 404` and malformed responses stop after three. Nothing links it into a PATH directory yet.
- `bin/` holds versioned helper scripts run by name, not hooks; `bin/wt-reap` reports which git worktrees are safe to remove (report-only by default; `--apply` never forces; only dependency and tool caches (`node_modules`, `__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `.gradle`, and `venv`/`.venv` holding `pyvenv.cfg`) are dropped without reading their files, any other ignored file, build outputs such as `dist` and `build` included, keeps the worktree unless `--include-ignored` (which lists the files first), secret-looking names (`.env*`, `*.env`, `.envrc`, `secrets.*`, `*secret*.json`, `*.tfstate*`, `.npmrc`, `.pypirc`, `.netrc`, `.git-credentials`, `*.pem`, `*.key`, `id_*`, `*.p12`, `*.keystore`, `credentials*`) keep it always (caches are searched by name only), an unreadable directory keeps it, and the ignored files are judged again just before each removal; it keeps worktrees whose index has assume-unchanged or skip-worktree flags, and counts only pull requests merged into the default branch, which needs `origin/HEAD` set as a symbolic ref) and needs `git` and `gh`. Nothing links it into a PATH directory yet (the `worktree-hygiene` skill's installer does not install it either; link it by hand). It replaces the retired `wt-cleanup` helper, which forced removals and is no longer shipped or installed by that skill. The cline, codex, gemini and opencode copies of the `worktree-hygiene` skill (`ai-code-agents/<harness>/skills/worktree-hygiene/`) still ship the old `wt-cleanup.sh` (uses `--force` and `-D`); they are not changed by the wt-reap work and are tracked here for a follow-up.

## Work convention
All work happens in a git worktree branched from the default branch, never in the primary checkout. A hook (`local-hooks/worktree-gate.sh`) denies edits and HEAD-changing git commands in a primary checkout.
- `ai-code-agents/claude/bin/checkback` : durable "tell me later" reminders (time or whitelisted read-only condition); unit files in `bin/systemd/`, installed by hand; see git-workflow-skills.md.
