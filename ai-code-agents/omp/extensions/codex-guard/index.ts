// omp wiring for the /codex-guard command, the ChatGPT/Codex guard switch. Two guards act on a Codex model:
//   A. our early switch (codex-usage-switch): moves a slot to Claude at its own limit;
//   B. omp's own usage reserve (retry.usageReservePct, health.model state "reserve"): omp falls back before the
//      first request once a plan is inside its last percent.
// `/codex-guard off` turns both off for Codex for a set time (5 hours, `codexUsageSwitch.guardOffHours`), so
// ChatGPT is used until it is really out; then the existing fallback chains take over. `/codex-guard on` ends
// it early, `/codex-guard` shows the status. The time is kept in a small state file shared by all sessions
// (state.ts); every reader checks the clock, so there are no timers and a running session notices at its next
// prompt or spawn.
//
// B is lifted by wrapping authStorage.health.model for the openai-codex provider only (as free-model-reserve
// does for free OpenCode Go models): a "reserve" result is reported healthy while the guard is off. "depleted",
// "unknown" and every other provider pass through unchanged.
// Command shape, from the installed omp: pi.registerCommand(name, { description, handler(args, ctx) }).
import { assessCodex, CODEX_PROVIDER, expandPatterns, parseSelector, resolveSlotThresholds, type Slot } from "../codex-usage-switch/decide.ts"
import { defaultReports, defaultRoles, defaultThresholds } from "../codex-usage-switch/index.ts"
import { clearOff, defaultGuardPath, formatLocalTime, readGuard, reserveLifted, resolveGuardMs, WRAP_MARK, writeOff } from "./state.ts"

export type Deps = {
  env?: Record<string, string | undefined>
  now?: () => number
  guardPath?: string
  readReports?: (ctx: any, provider: string) => Promise<any[]>
  readThresholds?: (ctx: any) => Promise<unknown>
  readRoles?: (ctx: any) => Promise<Record<string, unknown> | undefined>
}

type Pi = {
  on: (event: string, handler: (event: any, ctx: any) => unknown) => void
  registerCommand?: (name: string, def: { description: string; handler: (args: string, ctx: any) => unknown }) => void
}
const USAGE = "Usage: /codex-guard [on|off]   (no argument shows the status)"

// B: a Codex model inside omp's reserve is healthy while the guard is off; nothing else changes. This is the one
// Codex-only check; `isOff` is only asked for a Codex "reserve" result, so other providers never read the state.
export function guardOffResult<T extends { state?: string; accounts?: { state?: string }[] } | undefined>(provider: unknown, result: T, isOff: () => boolean): T {
  if (provider !== CODEX_PROVIDER || !result || result.state !== "reserve" || !isOff()) return result
  const accounts = Array.isArray(result.accounts) ? result.accounts.map((a) => (a?.state === "reserve" ? { ...a, state: "healthy" } : a)) : result.accounts
  return { ...result, state: "healthy", ...(accounts === undefined ? {} : { accounts }) } as T
}

const SLOT_NAMES: readonly [string, Slot][] = [["Orchestrator", "orchestrator"], ["High", "high"], ["Mid", "mid"], ["Low", "other"]]

export function makeExtension(deps: Deps = {}) {
  return (pi: Pi) => {
    const env = deps.env ?? process.env
    const now = deps.now ?? Date.now
    const path = deps.guardPath ?? defaultGuardPath(env)
    const readReports = deps.readReports ?? defaultReports
    const readThresholds = deps.readThresholds ?? defaultThresholds
    const readRoles = deps.readRoles ?? defaultRoles
    let wrapped = false // this extension has wrapped (or found wrapped) health.model in this process
    // The duration is read from config.yml each time the state is read, so an edit made while a session runs
    // cannot make a valid expiry look too far ahead. Unreadable config means the default 5 hours.
    const guardMsNow = async (ctx: any): Promise<number> => {
      try {
        return resolveGuardMs(await readThresholds(ctx)).ms
      } catch {
        return resolveGuardMs(undefined).ms
      }
    }
    const lifted = (ctx: any) => wrapped || reserveLifted(ctx)
    const LIFT_NO = "omp's own 10% reserve is not lifted in this session (the hook could not be installed), so omp can still move ChatGPT before it runs out"
    const say = (ctx: any, text: string) => {
      try {
        if (ctx?.ui?.notify) ctx.ui.notify(text, "info")
        else process.stderr.write(`${text}\n`)
      } catch {}
    }

    // For a launch with a model pattern (--model/--models), omp's creation-time preflight runs before any extension
    // can reach the auth storage, so its reserve can have put a fresh session on Claude. A model JC chose on purpose
    // looks the same from here, so nothing is switched and the cause is not asserted: one notice says what to do.
    const startupNotice = async (ctx: any) => {
      if (ctx?.agent?.kind === "sub" || !ctx?.model || ctx.model.provider === CODEX_PROVIDER) return
      const entries = ctx?.sessionManager?.getEntries?.()
      if (!Array.isArray(entries) || entries.some((e: any) => e?.type === "message")) return
      if (!readGuard(path, now(), await guardMsNow(ctx)).off) return
      const roles = await readRoles(ctx)
      const first = expandPatterns([typeof roles?.default === "string" ? roles.default.split(",")[0].trim() : ""], roles)[0]
      const sel = first ? parseSelector(first) : undefined
      if (sel?.provider !== CODEX_PROVIDER) return
      say(ctx, `ChatGPT guard is off, but this session started on ${ctx.model.provider}/${ctx.model.id}, not ${sel.provider}/${sel.id}. If you did not choose that (a --model launch can fall back under omp's own reserve), run /model to switch. Nothing was changed.`)
    }

    pi.on("session_start", async (_event, ctx) => {
      try {
        const health = ctx?.modelRegistry?.authStorage?.health
        if (health && typeof health.model === "function" && !health[WRAP_MARK]) {
          const original = health.model.bind(health)
          health.model = async (provider: string, options: any) => {
            const result = await original(provider, options)
            if (provider !== CODEX_PROVIDER || result?.state !== "reserve") return result
            const ms = await guardMsNow(ctx)
            const standby = !!ctx?.codexStandby?.isEnabled?.() || ctx?.codexStandby?.enabled === true
            return guardOffResult(provider, result, () => readGuard(path, now(), ms).off || standby)
          }
          Object.defineProperty(health, WRAP_MARK, { value: true, enumerable: false })
        }
        wrapped = !!health?.[WRAP_MARK]
        await startupNotice(ctx)
      } catch {
        // silent: omp keeps its own preflight
      }
    })

    const status = async (ctx: any): Promise<string> => {
      const raw = await readThresholds(ctx).catch(() => undefined)
      const g = readGuard(path, now(), resolveGuardMs(raw).ms)
      const lines = [g.off ? `ChatGPT guard: off until ${formatLocalTime(g.until!)} (${lifted(ctx) ? "Codex is used until it runs out; Claude and the other providers keep their reserve" : LIFT_NO})` : "ChatGPT guard: on"]
      const reports = await readReports(ctx, CODEX_PROVIDER).catch(() => [])
      const a = assessCodex(reports, now())
      lines.push(a.state === "unknown" ? "ChatGPT usage: not readable right now" : `ChatGPT usage: ${a.detail}`)
      const slots = resolveSlotThresholds(raw).slots
      lines.push("Slot limits (move to Claude at or under, 5h/7d left): " + SLOT_NAMES.map(([n, k]) => (slots[k].enabled === false ? `${n} off` : `${n} ${slots[k].fiveHourMinLeft}%/${slots[k].sevenDayMinLeft}%`)).join(", "))
      if (env.OMP_CODEX_USAGE_SWITCH === "off") lines.push("OMP_CODEX_USAGE_SWITCH=off was set at launch, so the early switch is off in this session whatever the guard says; omp's own reserve still follows the guard.")
      else lines.push("OMP_CODEX_USAGE_SWITCH=off at launch removes the early switch for that session; /codex-guard off covers it and omp's own reserve, for a time.")
      return lines.join("\n")
    }

    pi.registerCommand?.("codex-guard", {
      description: "Turn the ChatGPT/Codex usage guard on or off (off lasts a few hours, then it is on again)",
      handler: async (args: string, ctx: any) => {
        try {
          const arg = String(args ?? "").trim().toLowerCase()
          if (arg === "") return say(ctx, await status(ctx))
          if (arg !== "on" && arg !== "off") return say(ctx, USAGE)
          if (arg === "on") {
            clearOff(path)
            return say(ctx, "ChatGPT guard: on. The normal limits apply from the next prompt.")
          }
          const until = writeOff(path, now(), await guardMsNow(ctx))
          say(ctx, `ChatGPT guard: off until ${formatLocalTime(until)}${lifted(ctx) ? ", using it until it runs out" : `; ${LIFT_NO}`}. It comes back on by itself; /codex-guard on ends it early.`)
        } catch (e) {
          say(ctx, `codex-guard: could not change the setting (${e instanceof Error ? e.message : String(e)}).`)
        }
      },
    })
  }
}

export default makeExtension()
