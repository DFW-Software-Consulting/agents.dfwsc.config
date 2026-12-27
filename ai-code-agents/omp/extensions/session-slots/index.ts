// omp wiring for the session-slots extension. At the start of a fresh interactive session it shows the four
// slots (Orchestrator, High, Mid, Low): the model each runs on now and its Claude backup from
// retry.fallbackChains, noting a Codex model that is at its usage reserve and so runs on Claude. It is shown in
// a Yes/No confirm with Yes first (the default). Accepting changes nothing. Declining changes nothing either and
// says how to change models (/model, omp --preset). This extension never writes config.yml or sets a model.
//
// - No prompt in print/RPC (no UI), in subagents, or on a resumed or reloaded session; any error is swallowed
//   and startup is never held up (the handler returns at once; the usage reads, run in parallel, and the dialog
//   follow in the background, and nothing is shown if the session has moved on). Unreadable quota shows "usage unknown".
// - If omp has no ui.confirm, the same text goes out as a notification.
// Off switch: OMP_SESSION_SLOTS=off in the environment.
import { defaultGuardPath, readGuard, reserveLifted, resolveGuardMs } from "../codex-guard/state.ts"
import { resolveSlotThresholds } from "../codex-usage-switch/decide.ts"
import { defaultChains, defaultReports, defaultRoles, defaultThresholds, readAgentModelLines } from "../codex-usage-switch/index.ts"
import { buildRows, formatScreen, skipReason } from "./decide.ts"

export type Deps = {
  env?: Record<string, string | undefined>
  now?: () => number
  readReports?: (ctx: any, provider: string) => Promise<any[]>
  readChains?: (ctx: any) => Promise<unknown>
  readRoles?: (ctx: any) => Promise<Record<string, unknown> | undefined>
  readThresholds?: (ctx: any) => Promise<unknown>
  readAgentLines?: (ctx: any) => Promise<Record<string, string> | undefined> // agent name -> `model:` line
  guardPath?: string // the /codex-guard state file
  track?: (pending: Promise<unknown>) => void // lets a test wait for the dialog
}

type Pi = { on: (event: string, handler: (event: any, ctx: any) => unknown) => void }

const safe = async <T>(fn: () => Promise<T>): Promise<T | undefined> => {
  try {
    return await fn()
  } catch {
    return undefined
  }
}

function hasHistory(ctx: any): boolean {
  try {
    const entries = ctx?.sessionManager?.getEntries?.()
    return Array.isArray(entries) && entries.some((e: any) => e?.type === "message")
  } catch {
    return true // cannot tell: do not prompt
  }
}

export function makeExtension(deps: Deps = {}) {
  return (pi: Pi) => {
    const env = deps.env ?? process.env
    if (env.OMP_SESSION_SLOTS === "off") return
    const now = deps.now ?? Date.now
    const readReports = deps.readReports ?? defaultReports
    const readChains = deps.readChains ?? defaultChains
    const readRoles = deps.readRoles ?? defaultRoles
    const readThresholds = deps.readThresholds ?? defaultThresholds
    const readAgentLines = deps.readAgentLines ?? (async (ctx: any) => readAgentModelLines(undefined, typeof ctx?.cwd === "string" ? ctx.cwd : process.cwd()))

    const guardPath = deps.guardPath ?? defaultGuardPath(env)
    let generation = 0 // bumped on every session_start, so a late result for an earlier session is dropped

    // Everything slow happens here, off the handler: the reads run in parallel, errors are swallowed, and nothing
    // is shown if the session has already moved on (a newer start, or a message already in the session).
    const show = async (ctx: any, mine: number) => {
      try {
        const [roles, chains, codex, claude, rawThresholds, agentLines] = await Promise.all([
          safe(() => readRoles(ctx)),
          safe(() => readChains(ctx)),
          safe(() => readReports(ctx, "openai-codex")),
          safe(() => readReports(ctx, "anthropic")),
          safe(() => readThresholds(ctx)),
          safe(() => readAgentLines(ctx)),
        ])
        if (mine !== generation || hasHistory(ctx)) return
        const slotThresholds = resolveSlotThresholds(rawThresholds).slots
        const model = ctx?.model?.provider && ctx?.model?.id ? `${ctx.model.provider}/${ctx.model.id}` : undefined
        const reports = codex && claude ? [...codex, ...claude] : []
        const guard = readGuard(guardPath, now(), resolveGuardMs(rawThresholds).ms)
        const standby = !!ctx?.codexStandby?.isEnabled?.() || ctx?.codexStandby?.enabled === true
        const guardOff = guard.off || standby
        const text = formatScreen(buildRows({ model, agentLines, roles, chains, reports, now: now(), slotThresholds, guardOff }), { guardOffUntil: guard.off ? guard.until : undefined, reserveLifted: reserveLifted(ctx) || standby })
        const ui = ctx.ui
        if (typeof ui?.confirm !== "function") {
          ui?.notify?.(`Session slots\n${text.replace(/\n\nKeep these.*$/, "")}`, "info")
          return
        }
        const accepted = await ui.confirm("Session slots", text)
        if (accepted === false) ui.notify?.("Nothing changed. To use other models, run /model in this session, or restart with omp --preset <name>.", "info")
      } catch {
        // silent by design: startup is never blocked
      }
    }

    pi.on("session_start", (_event, ctx) => {
      try {
        const mine = ++generation
        if (skipReason({ hasUI: !!ctx?.hasUI, isSub: ctx?.agent?.kind === "sub", hasHistory: hasHistory(ctx), env })) return
        deps.track?.(show(ctx, mine)) // not awaited: the handler returns at once
      } catch {
        // silent by design
      }
    })
  }
}

export default makeExtension()
