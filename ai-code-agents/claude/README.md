# Claude Code Config

Configuration for [Claude Code](https://claude.ai/code) — Anthropic's terminal AI agent.

## Setup (New Machine)

From the repo root, link Claude Code config into `~/.claude/`:

```bash
./setup-agent-configs.sh claude

# Plannotator commands/skills require a separately installed Plannotator CLI.
# The shared setup script no longer installs that executable.
```

Manual equivalent:

```bash
mkdir -p ~/.claude

# Global instructions and settings
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/CLAUDE.md ~/.claude/CLAUDE.md
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/settings.json ~/.claude/settings.json
ln -sfn ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/agents ~/.claude/agents
ln -sfn ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/commands ~/.claude/commands
ln -sfn ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/skills ~/.claude/skills
```

The setup script refuses to replace existing real directories; move them aside manually if you want the maintained directory linked.

## GitHub MCP

GitHub MCP is configured through `~/.claude/settings.json`, which this repo's setup flow links to `ai-code-agents/claude/settings.json`.

Before launching Claude, make sure GitHub MCP can authenticate in one of these ways:

- Export `GITHUB_TOKEN` (or an equivalent token environment variable consumed by your MCP wrapper) in the shell.
- Authenticate `gh` so `github-mcp.sh` can fall back to `gh auth token`.

`ai-code-agents/claude/claude_desktop_config.json` also exists as a standalone desktop-style config artifact, but the repo's normal setup flow symlinks `settings.json` into `~/.claude/settings.json`.

## What's Included

| Directory | Purpose |
|---|---|
| `agents/` | Subagents — delegated tasks that run in isolated context |
| `commands/` | Slash commands (`/qa`, `/git`, `/smallwins`, etc.) |
| `skills/` | Reusable instruction sets loaded into agent context |
| `CLAUDE.md` | Short pointer note linked as the global instructions file; personal instructions are kept privately and are not versioned here |
| `settings.json` | Global settings (effort level, small model, theme) |

## Agents

**Linked agents** (the complete maintained `agents/` directory is linked to `~/.claude/agents/`) — available in every project:
- `orchestrator` — coordination-only delegation map for multi-agent work
- `executor` — general concrete implementation leaf for work no specialist owns
- `backend-architect`, `frontend-developer`, `deployment-engineer`, `test-automator` — specialist implementation/design leaf agents
- `codebase-locator` — finds files/dirs (haiku)
- `codebase-analyzer` — explains how code works (sonnet)
- `context-synthesis` — maps relationships between components (sonnet)
- `antipattern-sniffer` — audits code for smells and bad patterns (sonnet)
- `check` — runs lint, format, test, or typecheck (as requested) and returns a structured pass/fail report (haiku)
- `database-optimizer` — analyzes query plans, indexes, and ORM performance (sonnet)
- `devops-troubleshooter` — investigates incidents and observability gaps (sonnet)
- `performance-engineer` — profiles bottlenecks and optimization targets (sonnet)
- `git-workflow` — git/GitHub workflow only

**Built-in shadows** — same-named definitions that override Claude Code's
built-in agents solely to pin their model. Without these, built-ins inherit
the main session model (expensive). Frontmatter `model:` always wins over
built-ins' defaults, so every agent's tier stays explicit. Do NOT set
`CLAUDE_CODE_SUBAGENT_MODEL` in settings.json — it overrides frontmatter on
*all* agents and flattens the tiers.
- `Explore` — read-only fan-out search (sonnet)
- `general-purpose` — research and multi-step catch-all (sonnet)
- `Plan` — implementation planning, read-only (sonnet)

## Commands

| Command | What it does |
|---|---|
| `/qa` | Code review — cleanliness, idioms, coupling, cohesion |
| `/git` | Safe commit, push, PR, and issue workflows through `git-workflow` |
| `/lint` | Run lint in the check subagent and summarize issues |
| `/prettier` | Run Prettier check mode in the check subagent |
| `/smallwins` | Read-only codebase audit — dead code, naming, lint drift |
| `/wrap` | Inventory open session, git and GitHub items and close them one at a time |

## Plugins

Skills that only belong in some repositories are not linked globally. They are plugins in this repository's marketplace (`.claude-plugin/marketplace.json`):

| Plugin | Contents |
|---|---|
| `dfwsc` | DFWSC workflow skills: `/dfwsc:context`, `converge`, `design`, `diagnose`, `frontend`, `impact`, `issues`, `local-ci`, `preflight`, `prototype`, `resolve-conflicts`, `resume`, `review`, `review-fixes`, `ship`, `verify` |
| `craft-brain` | `/craft-brain:brain-locate`, `brain-story-split`, `brain-task-sync`, `standup-brief`. `brain-task-sync` is run by the `git-workflow` agent where the plugin is enabled |

Both are off until a repository enables them. Add the marketplace once from the checkout that serves your live config, install, then enable per repository:

```bash
claude plugin marketplace add <checkout>
claude plugin install dfwsc@dfwsc-agents
claude plugin install craft-brain@dfwsc-agents
# inside a repository that should have one of them:
claude plugin enable craft-brain@dfwsc-agents --scope local
```

## Skills

| Skill | What it does |
|---|---|
| `git-workflow` | Stub that points at the five git skills below; the `git-workflow` agent sequences them |
| `git-commit` | Group changes, propose messages for approval, commit what was approved |
| `git-verify` | Run the project's checks for the current commit and record a stamp |
| `git-push` | Publish the current branch with upstream tracking; returns `review-missing` when the push gate wants a recorded code review |
| `git-pr` | Open a pull request from a pushed branch using the PR template |
| `git-issue` | Create an issue from the issue template |
| `worktree-hygiene` | Git worktree management scripts |
| `codebase-research` | Structure map, symbol index, AST scan scripts |
| `biome-autofix` | Run Biome linter and auto-fix issues |
