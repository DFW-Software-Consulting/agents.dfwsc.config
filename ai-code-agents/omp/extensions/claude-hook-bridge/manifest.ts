// The Claude hook scripts this bridge runs, in order. First block wins, so the cheapest and most
// specific gates come first. `dir` is relative to the claude config folder (ai-code-agents/claude).
// `kinds` names the omp tool calls a script is registered for (the matchers in Claude's settings);
// a call runs only the scripts whose kind fits, in this list's order.
//
//   bash       the bash tool
//   file-write write, edit, ast_edit (Claude: Edit|Write|NotebookEdit)
//   read       read
//   task       task acceptance criteria (Claude: Agent|Task); OMP's routing guard runs natively in plan.ts
//   mcp-sql    MCP tools named *execute_sql / *apply_migration
//   mcp-mail   MCP tools with send, reply, forward or draft in the name
//   blocked    no script: tools the hooks cannot judge (plan.ts planBlocked): eval, debug, ssh, write operations of github and gitlab
// and, for the lifecycle events (events.ts; advisory, never a gate):
//   stop            end of the main session's turn (Claude: Stop)
//   prompt          a prompt of the main session (Claude: UserPromptSubmit)
//   session-start   the first prompt of a main session, and the first after a clear (Claude: SessionStart)
//   subagent-start  the first prompt of a subagent (Claude: SubagentStart)
//   handback        a subagent's final yield (Claude: the SubagentHandback pre-tool matcher)
//   brain-failure   a failed Brain MCP call (Claude: PostToolUseFailure, mcp__brain__.*)
export type GateKind = "bash" | "file-write" | "read" | "task" | "mcp-sql" | "mcp-mail" | "blocked" | "stop" | "prompt" | "session-start" | "subagent-start" | "handback" | "brain-failure"
export type BridgedScript = { file: string; dir: "local-hooks" | "hooks"; interpreter: "bash" | "python3"; kinds?: GateKind[] }

export const SCRIPTS: BridgedScript[] = [
  // Second layer for the main agent's read-only bash (the primary judge is delegate-gate/bash-allow.ts): the shared
  // write and test-run denial. It reads a payload without agent_id as the main session, so bridge.ts leaves it out
  // for subagents and while omp's own delegate gate is off.
  { file: "delegate-gate.sh", dir: "local-hooks", interpreter: "bash", kinds: ["bash"] },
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
  // Lifecycle scripts. The order keeps each event in the order of Claude's settings: Stop is cap, completion
  // gate, brain PR ask; UserPromptSubmit is reply-cap prompt, clock, completion gate; SessionStart is context
  // docs, clock. delegate-reminder.sh is not bridged: it tells the model to use Claude's Agent tool, set a model
  // per call and run pr-wait in Bash, which omp refuses (its delegation rule is in APPEND_SYSTEM.md).
  { file: "enforce-response-cap.sh", dir: "local-hooks", interpreter: "bash", kinds: ["stop"] },
  { file: "reply-cap-prompt.sh", dir: "local-hooks", interpreter: "bash", kinds: ["prompt"] },
  { file: "context-docs-start.sh", dir: "local-hooks", interpreter: "bash", kinds: ["session-start", "subagent-start"] },
  { file: "clock-reminder.sh", dir: "local-hooks", interpreter: "bash", kinds: ["session-start", "prompt"] },
  { file: "completion-gate.sh", dir: "local-hooks", interpreter: "bash", kinds: ["stop", "prompt"] },
  { file: "brain-pr-ask-gate.sh", dir: "local-hooks", interpreter: "bash", kinds: ["stop"] },
  { file: "handback-gate.sh", dir: "local-hooks", interpreter: "bash", kinds: ["handback"] },
  { file: "brain-schema-hint.sh", dir: "local-hooks", interpreter: "bash", kinds: ["brain-failure"] },
]

// The scripts registered for one kind of tool call, in chain order.
export const scriptsFor = (kind: GateKind): BridgedScript[] => SCRIPTS.filter((s) => s.kinds?.includes(kind))

// Env var that points at the claude config folder instead of the one next to this extension (tests).
export const CLAUDE_DIR_ENV = "OMP_HOOK_BRIDGE_CLAUDE_DIR"
