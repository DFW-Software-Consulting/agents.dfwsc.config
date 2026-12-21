// omp wiring for the session-slots extension. At the start of a fresh interactive session it shows the four
// slots (Orchestrator, High, Mid, Low): the model each runs on now and its Claude backup from
// retry.fallbackChains, noting a Codex model that is at its usage reserve and so runs on Claude. It is shown in
// a Yes/No confirm with Yes first (the default). Accepting changes nothing. Declining changes nothing either and
// says how to change models (/model, omp --preset). This extension never writes config.yml or sets a model.
//
// - No prompt in print/RPC (no UI), in subagents, or on a resumed or reloaded session; any error is swallowed
//   and startup is never held up (the dialog is not awaited). Unreadable quota shows "usage unknown".
// - If omp has no ui.confirm, the same text goes out as a notification.
// Off switch: OMP_SESSION_SLOTS=off in the environment.
import { resolveSlotThresholds } from "../codex-usage-switch/decide.ts"
import { defaultChains, defaultReports, defaultRoles, defaultThresholds } from "../codex-usage-switch/index.ts"
import { buildRows, formatScreen, skipReason } from "./decide.ts"

export type Deps = {
  env?: Record<string, string | undefined>
  now?: () => number
  readReports?: (ctx: any, provider: string) => Promise<any[]>
  readChains?: (ctx: any) => Promise<unknown>
  readRoles?: (ctx: any) => Promise<Record<string, unknown> | undefined>
  readThresholds?: (ctx: any) => Promise<unknown>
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

    pi.on("session_start", async (_event, ctx) => {
      try {
        if (skipReason({ hasUI: !!ctx?.hasUI, isSub: ctx?.agent?.kind === "sub", hasHistory: hasHistory(ctx), env })) return
        const roles = await safe(() => readRoles(ctx))
        const chains = await safe(() => readChains(ctx))
        const codex = await safe(() => readReports(ctx, "openai-codex"))
        const claude = await safe(() => readReports(ctx, "anthropic"))
        const slotThresholds = resolveSlotThresholds(await safe(() => readThresholds(ctx))).slots
        const model = ctx?.model?.provider && ctx?.model?.id ? `${ctx.model.provider}/${ctx.model.id}` : undefined
        const reports = codex && claude ? [...codex, ...claude] : []
        const text = formatScreen(buildRows({ model, roles, chains, reports, now: now(), slotThresholds }))
        const ui = ctx.ui
        if (typeof ui?.confirm !== "function") {
          ui?.notify?.(`Session slots\n${text.replace(/\n\nKeep these.*$/, "")}`, "info")
          return
        }
        // Not awaited: the dialog must not hold up session startup.
        const pending = Promise.resolve(ui.confirm("Session slots", text))
          .then((accepted) => {
            if (accepted === false) ui.notify?.("Nothing changed. To use other models, run /model in this session, or restart with omp --preset <name>.", "info")
          })
          .catch(() => {})
        deps.track?.(pending)
      } catch {
        // silent by design: startup is never blocked
      }
    })
  }
}

export default makeExtension()
