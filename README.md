# DFWSC Agents Config

This repository is the central home for DFWSC AI coding agent configuration, engineering standards, and day-to-day development workflow templates.

## What This Project Is For

Use this project to keep AI agent setup and engineering process docs in one place so teams can work consistently across tools.

## What's Included

| Directory | Purpose |
|-----------|---------|
| **[ai-code-agents/](ai-code-agents/)** | Agent setup, custom commands, and reusable skills |
| **[engineering-principles/](engineering-principles/)** | SOP, templates, and shared engineering standards |

## Quick Links

- **[SOP](engineering-principles/SOP.md)** — AI-assisted development workflow (4-gate process)
- **[Work Issue Template](engineering-principles/git/work-issue.md)** — Gate 1 and 2 templates
- **[Work PR Template](engineering-principles/git/work-pr.md)** — Gate 4 verification template
- **[AI Agent Configs](ai-code-agents/)** — Cline, OpenCode, Claude Code, Codex, Gemini, and Hermes setup guides

## Getting Started

1. Read the **[SOP](engineering-principles/SOP.md)** to understand the workflow.
2. Use the **[work issue template](engineering-principles/git/work-issue.md)** when starting new work.
3. Configure your AI agents using the guides in **[ai-code-agents/](ai-code-agents/)**.

## New Machine Setup

Clone the repo first:
```bash
git clone git@github.com:DFW-Software-Consulting/agents.dfwsc.config.git ~/dfwsc/agents.dfwsc.config
```

Then symlink the configs for whichever tools you use. The symlinks point your local tool config at the repo so changes stay in sync automatically.

```bash
cd ~/dfwsc/agents.dfwsc.config

# Link Claude Code, OpenCode, and Codex configs
./setup-agent-configs.sh all

# Or set up one piece
./setup-agent-configs.sh claude
./setup-agent-configs.sh claude-personal
./setup-agent-configs.sh opencode
./setup-agent-configs.sh codex
./setup-agent-configs.sh gemini
./setup-agent-configs.sh hermes
```

Use one canonical checkout when running setup; all managed OpenCode links point
to that checkout. The other tools' manual examples are below.

Re-running setup migrates a legacy directory of per-file links only when every
entry resolves to the same named entry in the intended source directory.
Unrelated links and real files are refused. Migration requires Python 3 and
retains the original links in a printed sibling `*.legacy.*/links` directory;
if creating the replacement fails, setup restores the original directory.

Install Claude Code, OpenCode, and/or Codex separately before launching them. This repo links their config and installs helper dependencies, but it does not install the AI tools themselves.

### OpenCode

```bash
./setup-agent-configs.sh opencode
opencode
```

Built-in **Build** is the default; built-in **Plan** remains available.
Specialists are optional except where project rules require independent review.
One global config owns model assignments; project configs keep only project
integrations. Git/secret safety and DFWSC review/verification gates remain active.

Setup links global instructions, terminal preferences, agents, commands, skills,
plugins, and helper tools. It refuses customized regular instruction/preference
files: merge them into the repository first, then back them up and move them
aside. Known legacy shell wrappers and MCP toggles are removed with a private
backup; unknown wrappers are refused. OpenCode watches configuration changes;
use `/reload` if needed, and open a fresh shell after launch-wiring changes.

Personal Claude configuration/authentication remains in `~/.claude-personal`,
selected through the Claude Agent provider rather than a shell wrapper.
No visual plan-review plugin, command, or skill is installed for OpenCode.
Setup no longer installs a shared plan-review executable; other tools'
configurations and an already-installed executable are untouched.

See [OpenCode setup](ai-code-agents/opencode/README.md) for machine-local
credentials, helper dependencies, and verification commands. Never commit tokens
or authentication files.

### Claude Code

```bash
# Global instructions and settings
mkdir -p ~/.claude/agents
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/CLAUDE.md ~/.claude/CLAUDE.md
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/settings.json ~/.claude/settings.json
ln -sfn ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/commands ~/.claude/commands
ln -sfn ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/skills ~/.claude/skills

# Global subagents (available in all projects)
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/agents/codebase-locator.md ~/.claude/agents/codebase-locator.md
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/agents/codebase-analyzer.md ~/.claude/agents/codebase-analyzer.md
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/agents/context-synthesis.md ~/.claude/agents/context-synthesis.md
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/agents/antipattern-sniffer.md ~/.claude/agents/antipattern-sniffer.md
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/agents/check.md ~/.claude/agents/check.md
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/agents/database-optimizer.md ~/.claude/agents/database-optimizer.md
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/agents/devops-troubleshooter.md ~/.claude/agents/devops-troubleshooter.md
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/claude/agents/performance-engineer.md ~/.claude/agents/performance-engineer.md
```

Broad implementation/design agents (backend-architect, deployment-engineer, etc.) are best copied per-project into `.claude/agents/` as needed rather than linked globally.

GitHub MCP is configured via `~/.claude/settings.json` in this setup. Before launching Claude, either export `GITHUB_TOKEN` (or equivalent) in your shell or authenticate `gh` so `github-mcp.sh` can fall back to `gh auth token`.

If you use the `personal` shell alias (`CLAUDE_CONFIG_DIR=~/.claude-personal claude`), run `./setup-agent-configs.sh claude-personal` to link the shared commands, skills, and core subagents into the personal config without replacing personal `settings.json`, credentials, sessions, or history.

### Codex

```bash
# Global instructions, defaults, subagents, prompts, and shared skills
mkdir -p ~/.codex ~/.agents
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/codex/AGENTS.md ~/.codex/AGENTS.md
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/codex/config.toml ~/.codex/config.toml
ln -sfn ~/dfwsc/agents.dfwsc.config/ai-code-agents/codex/agents ~/.codex/agents
ln -sfn ~/dfwsc/agents.dfwsc.config/ai-code-agents/codex/prompts ~/.codex/prompts
ln -sfn ~/dfwsc/agents.dfwsc.config/ai-code-agents/codex/skills ~/.agents/skills
```

Codex custom commands live in `~/.codex/prompts` and appear as `/prompts:<name>`, for example `/prompts:qa` or `/prompts:ce-pn`.

### Gemini CLI

```bash
mkdir -p ~/.gemini ~/.agents
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/gemini/GEMINI.md ~/.gemini/GEMINI.md
ln -sfn ~/dfwsc/agents.dfwsc.config/ai-code-agents/gemini/agents ~/.gemini/agents
ln -sfn ~/dfwsc/agents.dfwsc.config/ai-code-agents/gemini/commands ~/.gemini/commands
ln -sfn ~/dfwsc/agents.dfwsc.config/ai-code-agents/codex/skills ~/.agents/skills
```

Gemini is not included in `./setup-agent-configs.sh all`; run the explicit `gemini` target when you want these links.

### Hermes

```bash
./setup-agent-configs.sh hermes
```

Hermes reads this repo's skills in place. The script does not edit `~/.hermes/config.yaml`; it checks whether `skills.external_dirs` already has the path and prints the snippet to add if not. See [`ai-code-agents/hermes/README.md`](ai-code-agents/hermes/README.md).

### Reload shell

```bash
source ~/.bashrc  # or ~/.zshrc
```

## Contributing

- Place AI agent configurations in `ai-code-agents/`.
- Place engineering standards in `engineering-principles/`.
- Follow the 4-gate workflow defined in the SOP.
