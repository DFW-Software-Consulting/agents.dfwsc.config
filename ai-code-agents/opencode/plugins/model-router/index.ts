// Route subagent models by provider family: ChatGPT, then OpenCode Go, then Claude.
// Reactive only: a quota error (session.retry) marks a family exhausted in a small
// shared state file, and later subagent dispatches skip it until it resets.
// Pinned agents (the reviewers) are never touched; an explicit input.model wins.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { offFilePath, offSwitchState, readOffFile } from "../delegate-gate/off-switch.ts"

const OFF_FILE = "model-router.off"
const SUBAGENT_TOOLS = new Set(["subagent", "task"])
const MAX_RESET_MS = 8 * 24 * 60 * 60 * 1000

export type Routes = {
  order: string[]
  pinned: string[]
  cooldownMinutes?: number
  tiers: Record<string, Record<string, string>>
  agents: Record<string, { tier: string; models?: Record<string, string> }>
}
export type State = { exhausted: Record<string, number> }

// Which model to use for a subagent call, or undefined to leave the call untouched.
export function chooseModel(args: {
  agent: string | undefined
  explicitModel: string | undefined
  routes: Routes
  exhausted: Record<string, number>
  now: number
}): string | undefined {
  const { agent, explicitModel, routes, exhausted, now } = args
  if (!agent || (typeof explicitModel === "string" && explicitModel !== "")) return
  if (routes.pinned?.includes(agent)) return
  const entry = routes.agents?.[agent]
  if (!entry || !routes.order?.length) return
  const family = routes.order.find((f) => !(exhausted[f] > now)) ?? routes.order[routes.order.length - 1]
  return entry.models?.[family] ?? routes.tiers?.[entry.tier]?.[family]
}

const FAMILY_BY_TYPE: Record<string, string> = {
  "provider.go-limit": "opencode-go",
  "provider.chatgpt-limit": "openai",
  "provider.chatgpt-workspace-limit": "openai",
}

// Quota exhaustion only. A plain 429 or 5xx is transient and returns null.
export function classifyLimit(error: { type?: string; message?: string; status?: number } | undefined): string | null {
  if (!error) return null
  const byType = typeof error.type === "string" ? FAMILY_BY_TYPE[error.type] : undefined
  if (byType) return byType
  const message = typeof error.message === "string" ? error.message : ""
  if (/subscription_sharing_usage_limit_exceeded|ChatGPT usage limit reached/i.test(message)) return "openai"
  if (/OpenCode Go[^.]*usage limit reached/i.test(message)) return "opencode-go"
  if (/Claude Code subscription limit reached/i.test(message)) return "claude-agent"
  return null
}

// Epoch ms when the family is usable again.
export function resetTime(error: { message?: string; retryAfterMs?: number } | undefined, now: number, cooldownMinutes = 60): number {
  const fallback = now + cooldownMinutes * 60 * 1000
  const retry = error?.retryAfterMs
  if (typeof retry === "number" && Number.isFinite(retry) && retry > 0) return now + Math.min(retry, MAX_RESET_MS)
  const m = typeof error?.message === "string" ? /Resets at\s+([^\n]+?)\.?\s*$/i.exec(error.message) : null
  if (m) {
    const at = Date.parse(m[1])
    if (Number.isFinite(at) && at > now && at - now <= MAX_RESET_MS) return at
  }
  return fallback
}

const FAMILIES = new Set(["openai", "opencode-go", "claude-agent"])

// Missing, corrupt or unreadable state is empty. Expired entries, and entries more than
// MAX_RESET_MS ahead (the cap applied to reset times), are dropped.
export function loadState(path: string, now: number): State {
  const exhausted: Record<string, number> = {}
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))
    const entries = raw && typeof raw === "object" && !Array.isArray(raw) ? raw.exhausted : undefined
    if (entries && typeof entries === "object") {
      for (const [family, until] of Object.entries(entries)) {
        if (FAMILIES.has(family) && typeof until === "number" && Number.isFinite(until) && until > now && until - now <= MAX_RESET_MS) exhausted[family] = until
      }
    }
  } catch {}
  return { exhausted }
}

// Atomic (temp file + rename). Returns false instead of throwing.
export function saveState(path: string, state: State): boolean {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(tmp, JSON.stringify({ version: 1, exhausted: state.exhausted }) + "\n")
    renameSync(tmp, path)
    return true
  } catch {
    try {
      rmSync(tmp, { force: true })
    } catch {}
    return false
  }
}

export function statePath(env: Record<string, string | undefined> = process.env, home = homedir()) {
  return join(env.XDG_STATE_HOME || join(home, ".local", "state"), "opencode", "model-router-state.json")
}

function loadRoutes(): Routes | undefined {
  try {
    return JSON.parse(readFileSync(new URL("./routes.json", import.meta.url), "utf8"))
  } catch {
    return undefined
  }
}

export type RouterDeps = { env?: Record<string, string | undefined>; offFile?: string; statePath?: string }

// Factory so tests can inject the environment, the off-file path and the state path.
export function makeSetup(deps: RouterDeps = {}) {
  return async (ctx: any) => {
  const env = () => deps.env ?? process.env
  const stateFile = () => deps.statePath ?? statePath(env())
  const routerOff = (now: number) =>
    env().OPENCODE_MODEL_ROUTER === "off" || offSwitchState(readOffFile(deps.offFile ?? offFilePath(OFF_FILE, env())), now) === "active"

  await ctx.tool.hook("execute.before", (event: { tool: string; input: unknown }) => {
    try {
      if (!SUBAGENT_TOOLS.has(event.tool)) return
      const input = event.input as Record<string, unknown> | undefined
      if (!input) return
      const now = Date.now()
      if (routerOff(now)) return
      const routes = loadRoutes()
      if (!routes) return
      const agent = typeof input.agent === "string" ? input.agent : typeof input.subagent_type === "string" ? input.subagent_type : undefined
      const model = chooseModel({
        agent,
        explicitModel: typeof input.model === "string" ? input.model : undefined,
        routes,
        exhausted: loadState(stateFile(), now).exhausted,
        now,
      })
      if (model) input.model = model
    } catch {
      // routing must never break a dispatch; the agent keeps its configured model
    }
  })

  await ctx.session.hook("retry", (event: { error?: any; decision?: unknown }) => {
    try {
      const now = Date.now()
      if (routerOff(now)) return
      const family = classifyLimit(event.error)
      if (!family) return
      const path = stateFile()
      const state = loadState(path, now)
      const until = resetTime(event.error, now, loadRoutes()?.cooldownMinutes ?? 60)
      state.exhausted[family] = Math.max(state.exhausted[family] ?? 0, until)
      saveState(path, state)
      event.decision = { retry: false }
    } catch {}
  })
  }
}

export const setup = makeSetup()

export default { id: "dfwsc.model-router", setup }
