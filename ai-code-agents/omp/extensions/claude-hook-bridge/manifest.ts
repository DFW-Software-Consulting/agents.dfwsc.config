// The Claude hook scripts this bridge runs, in order. First block wins, so the cheapest and most
// specific gates come first. `dir` is relative to the claude config folder (ai-code-agents/claude).
// `kinds` names the omp tool calls a script is registered for (the matchers in Claude's settings);
// a call runs only the scripts whose kind fits, in this list's order.
//
//   bash       the bash tool
//   file-write write, edit, ast_edit (Claude: Edit|Write|NotebookEdit)
//   read       read
//   task       task (Claude: Agent|Task)
//   mcp-sql    MCP tools named *execute_sql / *apply_migration
//   mcp-mail   MCP tools with send, reply, forward or draft in the name
export type GateKind = "bash" | "file-write" | "read" | "task" | "mcp-sql" | "mcp-mail"
export type BridgedScript = { file: string; dir: "local-hooks" | "hooks"; interpreter: "bash" | "python3"; kinds?: GateKind[] }

export const SCRIPTS: BridgedScript[] = [
  { file: "git-guard.sh", dir: "local-hooks", interpreter: "bash", kinds: ["bash"] },
  { file: "commit-gate.sh", dir: "local-hooks", interpreter: "bash", kinds: ["bash"] },
  { file: "pr-gate.sh", dir: "local-hooks", interpreter: "bash", kinds: ["bash"] },
  { file: "checks-gate.sh", dir: "local-hooks", interpreter: "bash", kinds: ["bash"] },
  { file: "public-repo-text-gate.sh", dir: "local-hooks", interpreter: "bash", kinds: ["bash"] },
  { file: "worktree-gate.sh", dir: "local-hooks", interpreter: "bash", kinds: ["bash", "file-write"] },
  { file: "no-agent-mention.py", dir: "hooks", interpreter: "python3", kinds: ["bash"] },
  { file: "merge-gate.sh", dir: "local-hooks", interpreter: "bash", kinds: ["bash", "file-write"] },
  { file: "no-google-url-redirect.sh", dir: "local-hooks", interpreter: "bash", kinds: ["bash", "mcp-mail"] },
  { file: "shared-db-write-gate.sh", dir: "local-hooks", interpreter: "bash", kinds: ["mcp-sql"] },
  { file: "read-size-gate.sh", dir: "local-hooks", interpreter: "bash", kinds: ["read"] },
  { file: "require-acceptance-criteria.sh", dir: "local-hooks", interpreter: "bash", kinds: ["task"] },
]

// The scripts registered for one kind of tool call, in chain order.
export const scriptsFor = (kind: GateKind): BridgedScript[] => SCRIPTS.filter((s) => s.kinds?.includes(kind))

// Env var that points at the claude config folder instead of the one next to this extension (tests).
export const CLAUDE_DIR_ENV = "OMP_HOOK_BRIDGE_CLAUDE_DIR"
