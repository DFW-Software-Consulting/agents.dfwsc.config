// omp wiring for the codex-usage-switch extension. ChatGPT/Codex stays the default; when Codex has 20% or
// less left in its 5-hour window or 10% or less in its 7-day window (staggered per slot: mid 30/20, high 25/15), the main session moves to the Claude
// model named in retry.fallbackChains and moves back once both windows are above their line plus a margin.
//
// - Checks run at session start and before each new prompt (the `input` event), never in the middle of a
//   turn, and are skipped while the session is busy. Subagents get a `before_subagent_spawn` check; they
//   never change the parent's model.
// - Usage comes from omp's own cache (authStorage.usage.reports, the call behind `omp usage`), so this adds
//   no polling of its own.
// - Any error is swallowed: a prompt is never blocked and the model is left as it is.
// Off switches: OMP_CODEX_USAGE_SWITCH=off in the environment (this extension is not loaded at all), and the
// /codex-guard command (off for a set time, then on again; read at every prompt and spawn, see ../codex-guard/).
import { homedir } from "node:os"
import { join } from "node:path"
import { readdirSync, readFileSync } from "node:fs"
import { defaultGuardPath, readGuard, resolveGuardMs } from "../codex-guard/state.ts"
import { CODEX_PROVIDER, DEFAULT_THRESHOLDS, expandPatterns, newState, parseSelector, resolveSlotThresholds, slotOf, step, subagentChoice, type Slot, type State, type Thresholds } from "./decide.ts"

export type Deps = {
  env?: Record<string, string | undefined>
  now?: () => number
  readReports?: (ctx: any, provider: string) => Promise<any[]>
  readChains?: (ctx: any) => Promise<unknown>
  readRoles?: (ctx: any) => Promise<Record<string, unknown> | undefined>
  readThresholds?: (ctx: any) => Promise<unknown> // the raw `codexUsageSwitch` section of config.yml
  guardPath?: string // the /codex-guard state file (see ../codex-guard/state.ts)
}

type Pi = {
  on: (event: string, handler: (event: any, ctx: any) => unknown) => void
  setModel?: (model: any) => Promise<boolean> | boolean
  getThinkingLevel?: () => string | undefined
  setThinkingLevel?: (level: string) => unknown
}

// Reports come from omp's usage cache; the timeout bounds a cold fetch so a prompt is never held up long.
export const defaultReports = async (ctx: any, provider: string): Promise<any[]> => {
  const out = await ctx?.modelRegistry?.authStorage?.usage?.reports?.({ provider, background: true, signal: AbortSignal.timeout(4000) })
  return Array.isArray(out) ? out.filter((r) => r?.provider === provider) : []
}

// Read-only look at the live config.yml (never written here); undefined when it cannot be read.
const readConfig = (): any => {
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent")
  const yaml = (globalThis as any).Bun?.YAML
  if (!yaml) return undefined
  return yaml.parse(readFileSync(join(dir, "config.yml"), "utf8"))
}

export const defaultChains = async (): Promise<unknown> => readConfig()?.retry?.fallbackChains

export const defaultThresholds = async (): Promise<unknown> => readConfig()?.codexUsageSwitch

// The `model:` line of every agent file in `dir` (name -> line), read-only. `dir` defaults to the agents folder omp
// loads: `<PI_CODING_AGENT_DIR or ~/.omp/agent>/agents`, the same base readConfig uses. Undefined when it cannot
// be read; a file without a model line is skipped.
export const readAgentModelLines = (dir?: string): Record<string, string> | undefined => {
  try {
    const base = dir ?? join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent"), "agents")
    const out: Record<string, string> = {}
    for (const file of readdirSync(base).filter((f) => f.endsWith(".md")).sort()) {
      const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(join(base, file), "utf8"))?.[1] ?? ""
      const line = /^model:\s*(.+?)\s*$/m.exec(front)?.[1]?.replace(/^(["'])(.*)\1$/, "$2").trim()
      if (line) out[file.slice(0, -3)] = line
    }
    return out
  } catch {
    return undefined
  }
}

// The active modelRoles (a preset included), the same compatibility API the hook bridge uses for routing.
export const defaultRoles = async (ctx: any): Promise<Record<string, unknown> | undefined> => {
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
    const readThresholds = deps.readThresholds ?? defaultThresholds
    let state: State = newState()
    let savedThinking: string | undefined
    // Each subagent slot (mid, high, other) keeps its own latch and notices; the parent has `state`.
    let subStates: Partial<Record<Slot, State>> = {}
    let loaded: Record<Slot, Thresholds> | undefined
    let warned = false
    let guardMs = resolveGuardMs(undefined).ms
    let sawOff = false // this session saw the guard off, so an expiry gets one "back on" line
    const guardPath = deps.guardPath ?? defaultGuardPath(env)

    // Thresholds are read once per session; an invalid config warns once and keeps the defaults.
    const thresholds = async (ctx: any, slot: Slot): Promise<Thresholds> => {
      if (!loaded) {
        try {
          const raw = await readThresholds(ctx)
          const out = resolveSlotThresholds(raw)
          const hours = resolveGuardMs(raw)
          guardMs = hours.ms
          loaded = out.slots
          const warning = [out.warning, hours.warning].filter(Boolean).join(" ")
          if (warning && !warned) {
            warned = true
            tell(ctx, warning)
          }
        } catch {
          loaded = resolveSlotThresholds(undefined).slots
        }
      }
      return loaded[slot] ?? DEFAULT_THRESHOLDS
    }

    // The guard switch right now. Needs the configured duration, so thresholds are loaded first.
    const guardNow = async (ctx: any, say: boolean) => {
      await thresholds(ctx, "orchestrator")
      const g = readGuard(guardPath, now(), guardMs)
      if (g.off) sawOff = true
      else if (sawOff && say) {
        sawOff = false
        if (g.expired) tell(ctx, "ChatGPT guard is back on")
      }
      return g.off
    }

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
        const guardOff = await guardNow(ctx, true)
        const { state: next, action } = step(state, { model, reports, chain, now: now(), thresholds: await thresholds(ctx, "orchestrator"), guardOff })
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
      loaded = undefined
      warned = false
      sawOff = false
      subStates = {}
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
        const slot = slotOf(event) // the declared role (event.modelRole); patterns are already resolved ids
        const guardOff = await guardNow(ctx, false)
        const out = subagentChoice(subStates[slot] ?? newState(), { patterns, roles: roles ?? (await readRoles(ctx)), reports, chains, now: now(), thresholds: await thresholds(ctx, slot), guardOff })
        subStates[slot] = out.state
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
