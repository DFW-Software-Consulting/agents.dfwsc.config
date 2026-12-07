# OpenCode Config

Configuration for [OpenCode](https://opencode.ai) — terminal AI assistant.

## Setup (New Machine)

From the repo root, link OpenCode config into `~/.config/opencode/`:

```bash
./setup-agent-configs.sh opencode

# Optional: install the Plannotator CLI used by the configured plugin/commands
./setup-agent-configs.sh plannotator
```

Manual equivalent:

```bash
mkdir -p ~/.config/opencode
mkdir -p ~/.config/opencode/tools

# Global config (model, providers, agent model assignments)
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/opencode/global.opencode.json ~/.config/opencode/opencode.json
ln -sfn ~/dfwsc/agents.dfwsc.config/ai-code-agents/opencode/agents ~/.config/opencode/agents
ln -sfn ~/dfwsc/agents.dfwsc.config/ai-code-agents/opencode/commands ~/.config/opencode/commands
ln -sfn ~/dfwsc/agents.dfwsc.config/ai-code-agents/opencode/skills ~/.config/opencode/skills

# Local V2 plugins (auto-loaded from this directory): safety-guard, mixed-model-guard,
# free-mode, and dfwsc-reviewer-route. Without this link none of them load.
ln -sfn ~/dfwsc/agents.dfwsc.config/ai-code-agents/opencode/plugins ~/.config/opencode/plugins

# Read-only DB wrapper for working mode
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/opencode/tools/db-readonly.mjs ~/.config/opencode/tools/db-readonly.mjs

# Read-only DFWSC workflow preflight used by the orchestrators
ln -sf ~/dfwsc/agents.dfwsc.config/ai-code-agents/opencode/tools/dfwsc-workflow-state.mjs ~/.config/opencode/tools/dfwsc-workflow-state.mjs
npm install --prefix ~/.config/opencode better-sqlite3 pg mysql2 mssql
```

Add your API keys to your shell profile:
```bash
export OPENAI_API_KEY=your-key-here
```

## What's Included

| Directory/File | Purpose |
|---|---|
| `agents/` | Subagents with per-agent model assignments |
| `commands/` | Slash commands (`/qa`, `/git`, `/smallwins`, etc.) |
| `skills/` | Reusable instruction sets |
| `tools/` | Local utility scripts, including the read-only DB wrapper |
| `global.opencode.json` | Global config — symlink to `~/.config/opencode/opencode.json` |
| `opencode.json` | Project-level config with agent model assignments |

## Model Strategy

Launch an isolated OpenCode instance with a provider-only model profile:

```bash
opencode [directory]         # Mixed OpenCode Go and Claude subagent team
opencode-codex [directory]   # OpenAI Codex: Sol, Terra, and Luna
opencode-go [directory]      # OpenCode Go models only
opencode-claude [directory]  # Claude Agent: Opus, Sonnet, and Haiku
```

Each command passes additional arguments through to OpenCode and uses
`--standalone` so its model environment cannot leak into another profile through
the shared background service. Run any launcher with `--print-env` to inspect its
complete assignment without starting OpenCode.

New sessions use the profile-appropriate orchestrator primary agent. It
classifies each work unit, selects the narrowest specialist, and therefore
selects that specialist's model from the active profile. Fast lookup/check work
uses the fast tier, normal analysis and review use balanced specialists, and
implementation or high-risk work uses flagship specialists. Existing sessions
retain their previously selected primary agent; start a new session to use
automatic routing.

Mixed `opencode` sessions use `orchestrator-mixed`. On an explicit provider
quota, rate-limit, overload, or temporary model-capacity failure, it retries the
same specialist at the equivalent tier on the other allowed provider. Subagents
use only OpenCode Go and Claude: OpenCode Go → Claude or Claude → OpenCode Go.
Each is attempted at most once per work unit, then the orchestrator stops and
reports the capacity blocker. Provider-only launchers continue to use the strict
`orchestrator` and never cross their provider boundary.

The mixed profile keeps its conversational primary model independent, but does
not assign that model to any subagent. Mixed subagent environment overrides are
accepted only when they use an `opencode-go/*` or `claude-agent/*` model; the
launcher exits before starting OpenCode if an override, `OPENCODE_FREE_MODEL`, or
any subagent's config binding resolves to another provider or to nothing. At
runtime, `plugins/mixed-model-guard` pins any unbound subagent to an allowed
model, drops disallowed per-call subagent model overrides, and blocks any
remaining non-allowed model request from a child session.

| Profile | Flagship | Balanced | Fast |
|---|---|---|---|
| Mixed (default) | OpenCode Go Qwen or Claude Opus | Claude Sonnet and OpenCode Go GLM/Kimi/MiniMax by specialty | OpenCode Go GLM Flash |
| Codex | `openai/gpt-5.6-sol` | `openai/gpt-5.6-terra` | `openai/gpt-5.6-luna` |
| OpenCode Go | `opencode-go/qwen3.8-max` | GLM, Kimi, MiMo, and MiniMax models | `opencode-go/glm-5.3-flash` |
| Claude | `claude-agent/opus` | `claude-agent/sonnet` | `claude-agent/haiku` |

`tools/model-profile.sh` contains the complete per-agent assignments and allows
environment-variable overrides for individual tiers.

## DFWSC projects

Both orchestrators select a workflow before implementation, review, verification,
or Git work by having `check` run the read-only preflight:

```bash
node ~/.config/opencode/tools/dfwsc-workflow-state.mjs --cwd <repo> --operation deliver|review|ship [--cli <path>]
```

It prints JSON with `state` (`generic`, `dfwsc`, or `blocked`), `reasons`,
`effectiveRoot`, and per-operation `capabilities`, and exits 3 when blocked. Config
is resolved like the stack's hooks: git toplevel, then the main worktree root, then
the directory. No DFWSC files means `generic` (the existing workflow, unchanged).
Malformed config, orphaned or modified installation files, a reviewer that is not
default-deny read-only, an unhealthy `dfwsc-stack doctor`, an incompatible reviewer
route, or (for `ship`) no preinstalled `dfwsc-stack` CLI means `blocked`: report it,
never fall back to the generic flow. Git is run with inherited `GIT_*` variables
removed; if git cannot run where a repository or DFWSC files exist above the cwd, the
result is `blocked` (`git-unavailable`). Every loaded copy of the reviewer, skills, and
plugin between the cwd and the worktree root must match the install manifest, and no
project config may redefine `dfwsc-reviewer`.

The preflight writes nothing, but it does execute the CLI's `doctor`, so the CLI must
be trusted: `--cli` or `DFWSC_STACK_CLI` must be absolute, only absolute `PATH`
entries are searched, and a CLI whose real path lies inside the inspected project is
refused (`cli-untrusted`). A separate stack checkout or global install is allowed. The
CLI is never installed.

In a `dfwsc` project the DFWSC skills own delivery, review, verification, and
shipping. Implementation workers change code, `check` runs verification and
`dfwsc-stack verify` (the only command that writes the stamp), the coordinator
invokes the project's `dfwsc-reviewer` directly, and `git-runner` performs only the
authorized Git/PR steps. The generic `git-workflow` defers to DFWSC before its own
phases.

Reviewer routing is personal, never in the portable stack templates.
`tools/model-profile.sh` binds `dfwsc-reviewer` to `claude-agent/sonnet` in the
mixed and Claude profiles. In the Codex and Go profiles, and in mixed free mode, the
route is reported as blocked (`OPENCODE_DFWSC_REVIEWER_ROUTE`), the reviewer is bound
to an unroutable placeholder model, and `plugins/dfwsc-reviewer-route` refuses the
reviewer call. The plugin also drops every per-call reviewer model override (there is
no approved fallback route) and, in plain `opencode` without a launcher profile, pins
the reviewer to `claude-agent/sonnet` explicitly. The `dfwsc-reviewer` entries in `global.opencode.json` and
`opencode.json` are deny-all placeholders that carry the model binding; a project's
own reviewer file supplies the real prompt and permissions.

## Agents

See the [`agents/`](agents/) directory for the active agent definitions and invocation guidance.

## Additional Resources

- [awesome-opencode](https://github.com/awesome-opencode/awesome-opencode) — curated list of OpenCode plugins, skills, agents, and community resources
- [plannotator](https://plannotator.ai) — visual plan review UI (already configured as a plugin)
- [OpenCode V2 docs](https://opencode.ai/v2/docs/)

| Command | What it does |
|---|---|
| `/qa` | Code review — cleanliness, idioms, coupling, cohesion |
| `/git` | Safe commit, push, PR, and issue workflows through `git-workflow` |
| `/lint` | Run lint in the check subagent and summarize issues |
| `/prettier` | Run Prettier check mode in the check subagent |
| `/smallwins` | Read-only codebase audit — dead code, naming, lint drift |
| `/ce/prompt` | Build or improve an agent prompt artifact |
| `/ce/rr` | Research the codebase and save findings |
| `/ce/QA` | Read-only QA review of recent changes |
| `/ce/slop` | Remove AI-generated bloat from diff against main |
| `/ce/cm` | Context compact — summarize state before token limit |
| `/ce/kb-log` | Create a knowledge base entry |

## Skills

| Skill | What it does |
|---|---|
| `git-workflow` | Safe commit/push/PR lifecycle with pre-hook enforcement |
| `worktree-hygiene` | Git worktree management scripts |
| `codebase-research` | Structure map, symbol index, AST scan scripts |
| `deep-review-workflow` | Autonomous code review + fix workflow |
| `biome-autofix` | Run Biome linter and auto-fix issues |
| `fallow` | JavaScript/TypeScript codebase health, dead-code, duplication, boundaries, and changed-code risk |
| `new-skill` | Scaffold a new skill across all tools |
