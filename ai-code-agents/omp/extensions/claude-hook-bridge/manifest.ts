// The Claude hook scripts this bridge runs, in order. First block wins, so the cheapest and most
// specific gates come first. `dir` is relative to the claude config folder (ai-code-agents/claude).
export type BridgedScript = { file: string; dir: "local-hooks" | "hooks"; interpreter: "bash" | "python3" }

export const SCRIPTS: BridgedScript[] = [
  { file: "git-guard.sh", dir: "local-hooks", interpreter: "bash" },
  { file: "commit-gate.sh", dir: "local-hooks", interpreter: "bash" },
  { file: "pr-gate.sh", dir: "local-hooks", interpreter: "bash" },
  { file: "checks-gate.sh", dir: "local-hooks", interpreter: "bash" },
  { file: "public-repo-text-gate.sh", dir: "local-hooks", interpreter: "bash" },
  { file: "worktree-gate.sh", dir: "local-hooks", interpreter: "bash" },
  { file: "no-agent-mention.py", dir: "hooks", interpreter: "python3" },
]

// Env var that points at the claude config folder instead of the one next to this extension (tests).
export const CLAUDE_DIR_ENV = "OMP_HOOK_BRIDGE_CLAUDE_DIR"
