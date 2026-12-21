// Builds a before_subagent_spawn event in the shape the installed omp emits (~/.local/bin/omp, read 2026-12-20).
// Evidence, from the bundled coding-agent source in that binary:
//   BA():  emitBeforeSubagentSpawn({ type: "before_subagent_spawn", agent, invocationKind, modelRole: l.modelRole,
//          patterns: l.modelOverride ?? [], spawnKey, ... })
//   Yje(): { patterns, role: Nm(source, settings) } where source is the request model, else the
//          task.agentModelOverrides entry, else the agent file's `model:` line (a per-call model gives
//          { patterns: [model], role: undefined }).
//   Ea()/fs(): every `@role` / `pi/role` that is configured (or built in) is replaced by that role's concrete
//          model list; an alias survives only for a role that is not set.
//   Nm():  the first comma part of the source that is `@role` or `pi/role` (any `:level` dropped) naming a
//          configured or built-in role, returned as the bare role name ("sub-work", never "@sub-work").
// So a real spawn carries resolved ids in `patterns` and the declared role, bare, in `modelRole`.

const LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"])
const roleOf = (part) => {
  const head = part.split(":", 1)[0]
  return head.startsWith("@") ? head.slice(1) : head.startsWith("pi/") ? head.slice(3) : undefined
}

// declared: the source string ("@sub-work, @claude-work"); roles: the configured modelRoles; perCall: a model
// the call supplied itself (no role is derived from it).
export function spawnEvent({ declared, roles, perCall, agent = "executor" }) {
  const resolve = (raw) =>
    raw.split(",").map((p) => p.trim()).filter(Boolean).flatMap((part) => {
      const role = roleOf(part)
      const value = role !== undefined ? roles?.[role] : undefined
      if (typeof value !== "string" || !value.trim()) return [part]
      const level = part.split(":").slice(1).join(":")
      return resolve(value).map((m) => (level && LEVELS.has(level) && !LEVELS.has(m.split(":").pop()) ? `${m}:${level}` : m))
    })
  if (perCall !== undefined) return { type: "before_subagent_spawn", agent, invocationKind: "task", modelRole: undefined, patterns: [perCall.trim()], spawnKey: "t:0" }
  const modelRole = declared.split(",").map((p) => p.trim()).map(roleOf).find((r) => r !== undefined && typeof roles?.[r] === "string" && roles[r].trim())
  return { type: "before_subagent_spawn", agent, invocationKind: "task", modelRole, patterns: resolve(declared), spawnKey: "t:0" }
}
