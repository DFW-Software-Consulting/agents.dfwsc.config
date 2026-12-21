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
import { assessCodex, CODEX_PROVIDER, resolveSlotThresholds, type Slot } from "../codex-usage-switch/decide.ts"
import { defaultReports, defaultThresholds } from "../codex-usage-switch/index.ts"
import { clearOff, defaultGuardPath, formatLocalTime, readGuard, resolveGuardMs, writeOff } from "./state.ts"

export type Deps = {
  env?: Record<string, string | undefined>
  now?: () => number
  guardPath?: string
  readReports?: (ctx: any, provider: string) => Promise<any[]>
  readThresholds?: (ctx: any) => Promise<unknown>
}

type Pi = {
  on: (event: string, handler: (event: any, ctx: any) => unknown) => void
  registerCommand?: (name: string, def: { description: string; handler: (args: string, ctx: any) => unknown }) => void
}
const MARK = Symbol.for("omp.codexGuard.wrapped")
const USAGE = "Usage: /codex-guard [on|off]   (no argument shows the status)"

// B: a Codex model inside omp's reserve is healthy while the guard is off; nothing else changes.
export function guardOffResult<T extends { state?: string; accounts?: { state?: string }[] } | undefined>(provider: unknown, result: T, off: boolean): T {
  if (!off || provider !== CODEX_PROVIDER || !result || result.state !== "reserve") return result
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
    let guardMs = resolveGuardMs(undefined).ms

    const loadMs = async (ctx: any) => {
      try {
        guardMs = resolveGuardMs(await readThresholds(ctx)).ms
      } catch {
        guardMs = resolveGuardMs(undefined).ms
      }
    }
    const say = (ctx: any, text: string) => {
      try {
        if (ctx?.ui?.notify) ctx.ui.notify(text, "info")
        else process.stderr.write(`${text}\n`)
      } catch {}
    }

    pi.on("session_start", async (_event, ctx) => {
      try {
        await loadMs(ctx)
        const health = ctx?.modelRegistry?.authStorage?.health
        if (!health || typeof health.model !== "function" || health[MARK]) return
        const original = health.model.bind(health)
        health.model = async (provider: string, options: any) => {
          const result = await original(provider, options)
          if (provider !== CODEX_PROVIDER) return result
          return guardOffResult(provider, result, readGuard(path, now(), guardMs).off)
        }
        Object.defineProperty(health, MARK, { value: true, enumerable: false })
      } catch {
        // silent: omp keeps its own preflight
      }
    })

    const status = async (ctx: any): Promise<string> => {
      const raw = await readThresholds(ctx).catch(() => undefined)
      guardMs = resolveGuardMs(raw).ms
      const g = readGuard(path, now(), guardMs)
      const lines = [g.off ? `ChatGPT guard: off until ${formatLocalTime(g.until!)} (Codex is used until it runs out; Claude and the other providers keep their reserve)` : "ChatGPT guard: on"]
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
          guardMs = resolveGuardMs(await readThresholds(ctx).catch(() => undefined)).ms
          const until = writeOff(path, now(), guardMs)
          say(ctx, `ChatGPT guard: off until ${formatLocalTime(until)}, using it until it runs out. It comes back on by itself; /codex-guard on ends it early.`)
        } catch (e) {
          say(ctx, `codex-guard: could not change the setting (${e instanceof Error ? e.message : String(e)}).`)
        }
      },
    })
  }
}

export default makeExtension()
