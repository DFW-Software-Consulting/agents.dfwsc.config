// Defense in depth for dangerous Git commands. Global V2 policies are the
// non-overridable control; this hook catches semantic variants before execution.

const RULES: readonly [RegExp, string][] = [
  [/(?:^|\s)--no-verify(?:\s|$)/i, "Git hook bypass (--no-verify) is blocked"],
  [/(?:^|\s)HUSKY\s*=\s*0(?:\s|$)/i, "Git hook bypass (HUSKY=0) is blocked"],
  [/(?:^|\s)SKIP\s*=\s*\S+/i, "Git hook bypass (SKIP=...) is blocked"],
  [/\bcore\.hooksPath\b/i, "Changing or overriding core.hooksPath is blocked"],
  [/\bgit\b[\s\S]*\bcommit\b[\s\S]*(?:^|\s)-n(?:\s|$)/i, "Git hook bypass (commit -n) is blocked"],
  [/\bgit\b[\s\S]*\bpush\b[\s\S]*(?:--force(?:-with-lease|-if-includes)?|-f)(?:[=\s]|$)/i, "Force push is blocked"],
  [/\bgit\b[\s\S]*\bpush\b[\s\S]*(?:--mirror|--delete|--prune|-d)(?:[=\s]|$)/i, "Destructive push is blocked"],
  [/\bgit\b[\s\S]*\bpush\b[\s\S]*(?:^|\s)(?:\+|:)\S+/i, "Force/delete push refspec is blocked"],
  [/\bgit\b[\s\S]*\b(?:reset|rebase|filter-branch|filter-repo|replace|update-ref|clean|restore)\b(?!:)/i, "History rewrite or destructive cleanup is blocked"],
  [/\bgit\b[\s\S]*\bcommit\b[\s\S]*--amend\b/i, "Commit history rewrite is blocked"],
  [/\bgit\b[\s\S]*\bcommit\b[\s\S]*(?:^|\s)-(?:C|c)\s+HEAD(?:\s|$)/i, "Commit reuse from HEAD is blocked"],
  [/\bgit\b[\s\S]*\breflog\s+expire\b/i, "Reflog expiration is blocked"],
  [/\bgit\b[\s\S]*\bbranch\b[\s\S]*(?:^|\s)-D(?:\s|$)/, "Forced branch deletion is blocked"],
  // `-Dr` cluster; flags are matched within one command (no `;`, `&`, `|` or newline between them).
  [/\bgit\b[^;&|\n]*\bbranch\b[^;&|\n]*(?:^|\s)-[a-zA-Z]*D[a-zA-Z]*(?:\s|$)/, "Forced branch deletion is blocked"],
  // Delete (`-d`, `--delete`) and force (`-f`, `--force`) in any order or cluster, e.g. `-df`, `-fd`, `-d -f`.
  [/\bgit\b[^;&|\n]*\bbranch\b(?=[^;&|\n]*(?:^|\s)(?:-[a-zA-Z]*d[a-zA-Z]*|--delete)(?:\s|$))(?=[^;&|\n]*(?:^|\s)(?:-[a-zA-Z]*f[a-zA-Z]*|--force)(?:\s|$))/, "Forced branch deletion is blocked"],
  [/\bgit\b[\s\S]*\bstash\s+(?:drop|clear)\b/i, "Stash deletion is blocked"],
  [/\bgit\b[\s\S]*\bworktree\s+remove\b[\s\S]*(?:--force|-f)(?:\s|$)/i, "Forced worktree removal is blocked"],
  // `config` as its own shell word, `git-config`, `--config`/`--config-env`, or the repo config file.
  // Dotted names (`vite.config.ts`, `~/.config`, `agents.dfwsc.config`) are paths, not config access.
  [/\bgit-config\b|\bgit\b[\s\S]*(?:(?<![\w.-])config(?![\w.-])|--config(?:-env)?(?![\w-])|\.git\/config\b)/i, "Git configuration changes are blocked"],
  [/\bgit\b[\s\S]*\b(?:checkout|switch)\b[\s\S]*(?:--force|--discard-changes|-f)(?:\s|$)/i, "Forced branch switching is blocked"],
  // Combined short flags (`-nm`, `-anm`, `-sn`, `-fu`, `-uf`). No `i` flag on purpose: with it the excluded-letter
  // classes would also exclude lowercase `s`/`S` and let `-sn` through. Clusters past an argument-taking flag
  // (`-m`, `-F`, `-C`, `-c`, `-t`, `-S`, `-u` for commit; `-o` for push) are values, not flags, and stay allowed.
  // Glob policies cannot express "before an argument-taking flag", so clusters beyond the ones enumerated in
  // global.opencode.json and agents/git-runner.md are caught by this plugin only.
  [/\bgit\b[\s\S]*\bcommit\b[\s\S]*(?:^|\s)-[^\s\-mFCctSu]*n\S*(?:\s|$)/, "Git hook bypass (combined short flags with -n) is blocked"],
  [/\bgit\b[\s\S]*\bpush\b[\s\S]*(?:^|\s)-[^\s\-o]*f\S*(?:[=\s]|$)/, "Force push (combined short flags with -f) is blocked"],
]

const commandFrom = (input: unknown) => {
  if (typeof input === "string") return input
  if (!input || typeof input !== "object") return
  const value = input as Record<string, unknown>
  for (const key of ["command", "cmd", "script"]) {
    if (typeof value[key] === "string") return value[key] as string
  }
}

export const blockedReason = (command: string) => {
  const normalized = command.replace(/\\\r?\n/g, " ").replace(/["']/g, "").replace(/\s+/g, " ").trim()
  if (!/\bgit\b/i.test(normalized)) return
  return RULES.find(([pattern]) => pattern.test(normalized))?.[1]
}

export async function setup(ctx: any) {
  await ctx.tool.hook("execute.before", (event: { tool: string; input: unknown }) => {
    if (event.tool !== "shell" && event.tool !== "bash") return
    const command = commandFrom(event.input)
    if (!command) return
    const reason = blockedReason(command)
    if (reason) throw new Error(`[safety-guard] ${reason}`)
  })
}

export default { id: "dfwsc.safety-guard", setup }
