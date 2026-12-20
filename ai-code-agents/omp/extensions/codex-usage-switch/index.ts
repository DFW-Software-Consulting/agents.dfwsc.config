// omp wiring for the codex-usage-switch extension. ChatGPT/Codex stays the default; when Codex has 20% or
// less left in its 5-hour window or 10% or less in its 7-day window, the main session moves to the Claude
// model named in retry.fallbackChains and moves back once both windows are above their line plus a margin.
//
// - Checks run at session start and before each new prompt (the `input` event), never in the middle of a
//   turn, and are skipped while the session is busy. Subagents get a `before_subagent_spawn` check; they
//   never change the parent's model.
// - Usage comes from omp's own cache (authStorage.usage.reports, the call behind `omp usage`), so this adds
//   no polling of its own.
// - Any error is swallowed: a prompt is never blocked and the model is left as it is.
// Off switch: OMP_CODEX_USAGE_SWITCH=off in the environment.
import { homedir } from "node:os"
import { join } from "node:path"
import { readFileSync } from "node:fs"
import { CODEX_PROVIDER, expandPatterns, newState, parseSelector, step, subagentChoice, type State } from "./decide.ts"

export type Deps = {
  env?: Record<string, string | undefined>
  now?: () => number
  readReports?: (ctx: any, provider: string) => Promise<any[]>
  readChains?: (ctx: any) => Promise<unknown>
  readRoles?: (ctx: any) => Promise<Record<string, unknown> | undefined>
}

type Pi = {
  on: (event: string, handler: (event: any, ctx: any) => unknown) => void
  setModel?: (model: any) => Promise<boolean> | boolean
  getThinkingLevel?: () => string | undefined
  setThinkingLevel?: (level: string) => unknown
}

// Reports come from omp's usage cache; the timeout bounds a cold fetch so a prompt is never held up long.
const defaultReports = async (ctx: any, provider: string): Promise<any[]> => {
  const out = await ctx?.modelRegistry?.authStorage?.usage?.reports?.({ provider, background: true, signal: AbortSignal.timeout(4000) })
  return Array.isArray(out) ? out.filter((r) => r?.provider === provider) : []
}

const defaultChains = async (): Promise<unknown> => {
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent")
  const yaml = (globalThis as any).Bun?.YAML
  if (!yaml) return undefined
  return yaml.parse(readFileSync(join(dir, "config.yml"), "utf8"))?.retry?.fallbackChains
}

// The active modelRoles (a preset included), the same compatibility API the hook bridge uses for routing.
const defaultRoles = async (ctx: any): Promise<Record<string, unknown> | undefined> => {
  const { SettingsManager } = await import("@oh-my-pi/pi-coding-agent")
  const settings = SettingsManager.create(ctx?.cwd ?? process.cwd())
  await settings.reloadFromDisk()
  return settings.getModelRoles()
}

// With a UI the line is a notification; in print or RPC mode it goes to stderr, which leaves stdout alone.
function tell(ctx: any, line: string) {
  try {
    if (ctx?.hasUI && ctx.ui?.notify) ctx.ui.notify(line, "info")
    else if (ctx?.hasUI === false && ctx?.agent?.kind !== "sub") process.stderr.write(`${line}\n`)
  } catch {}
}

const keyOf = (m: any) => (m?.provider && m?.id ? `${m.provider}/${m.id}` : undefined)

export function makeExtension(deps: Deps = {}) {
  return (pi: Pi) => {
    const env = deps.env ?? process.env
    if (env.OMP_CODEX_USAGE_SWITCH === "off") return
    const now = deps.now ?? Date.now
    const readReports = deps.readReports ?? defaultReports
    const readChains = deps.readChains ?? defaultChains
    const readRoles = deps.readRoles ?? defaultRoles
    let state: State = newState()
    let savedThinking: string | undefined

    const check = async (ctx: any) => {
      if (ctx?.agent?.kind === "sub") return
      try {
        if (typeof ctx?.isIdle === "function" && !ctx.isIdle()) return
        const model = keyOf(ctx?.model)
        if (!model) return
        const isCodex = model.startsWith(`${CODEX_PROVIDER}/`)
        if (!isCodex && !state.switched) {
          // Nothing to decide, but keep track of the model so a later manual pick is told apart.
          state = step(state, { model, reports: [], now: now() }).state
          return
        }
        const reports = [...(await readReports(ctx, CODEX_PROVIDER)), ...(isCodex ? await readReports(ctx, "anthropic") : [])]
        const chain = isCodex ? ((await readChains(ctx)) as any)?.[model] : undefined
        const before = state
        const { state: next, action } = step(state, { model, reports, chain, now: now() })
        state = next
        if (action.type === "say") return tell(ctx, action.line)
        if (action.type !== "switch" && action.type !== "back") return
        const wanted = action.type === "switch" ? { provider: action.target.provider, id: action.target.id, thinking: action.target.thinking } : (() => {
          const t = parseSelector(action.to)!
          return { provider: t.provider, id: t.id, thinking: savedThinking }
        })()
        const entry = ctx?.modelRegistry?.find?.(wanted.provider, wanted.id)
        if (!entry) {
          state = before
          return
        }
        const level = pi.getThinkingLevel?.()
        if (!(await pi.setModel?.(entry))) {
          state = before
          return
        }
        state = { ...state, lastModel: `${wanted.provider}/${wanted.id}` }
        if (action.type === "switch") savedThinking = level
        if (wanted.thinking) await pi.setThinkingLevel?.(wanted.thinking)
        tell(ctx, action.line)
      } catch {
        // silent by design
      }
    }

    pi.on("session_start", async (_event, ctx) => {
      state = newState()
      savedThinking = undefined
      await check(ctx)
    })
    pi.on("input", async (_event, ctx) => {
      await check(ctx)
      return undefined
    })
    pi.on("before_subagent_spawn", async (event, ctx) => {
      try {
        const patterns = Array.isArray(event?.patterns) ? event.patterns.filter((p: unknown) => typeof p === "string") : []
        if (patterns.length === 0) return undefined
        // Cheap pre-check on the literal first entry; a role alias needs the roles to know its provider.
        const roles = patterns[0].startsWith(`${CODEX_PROVIDER}/`) ? undefined : await readRoles(ctx)
        const first = expandPatterns(patterns.slice(0, 1), roles)[0]
        if (!first || !first.startsWith(`${CODEX_PROVIDER}/`)) return undefined
        const reports = [...(await readReports(ctx, CODEX_PROVIDER)), ...(await readReports(ctx, "anthropic"))]
        const chains = await readChains(ctx)
        const out = subagentChoice(state, { patterns, roles: roles ?? (await readRoles(ctx)), reports, chains, now: now() })
        state = out.state
        if (out.line) tell(ctx, out.line)
        if (!out.target) return undefined
        return { model: [out.target.selector], note: `Codex usage is low; routed to the Claude target from the ${out.source}.` }
      } catch {
        return undefined
      }
    })
  }
}

export default makeExtension()
