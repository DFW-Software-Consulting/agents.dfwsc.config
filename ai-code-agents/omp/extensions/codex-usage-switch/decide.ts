// Pure decision logic for the codex-usage-switch extension. Nothing here reads files, the network or omp
// state: the wiring in index.ts passes usage reports, the configured fallback chain and the clock in.
//
// Why this exists: omp's own usage-aware fallback (retry.usageReservePct) is one percentage applied to the
// worst window of an account, and the fallback it makes is pinned for the session. JC wants 20% for the
// 5-hour window and 10% for the 7-day window, and a way back. See omp/README.md, "Codex usage switch".

export const THRESHOLDS = Object.freeze({
  fiveHourMinLeft: 20, // Codex moves to Claude at this much or less left in the 5-hour window
  sevenDayMinLeft: 10, // ... or this much or less left in the 7-day window
  margin: 5, // it moves back only when both windows are more than threshold + margin
  claudeMinLeft: 10, // Claude counts as near its limit at this much or less left in any shared window
  maxAgeMs: 30 * 60 * 1000, // an older usage report counts as unknown
})

export const CODEX_PROVIDER = "openai-codex"
export const TARGET_PROVIDERS = ["anthropic"] // only subscription logins; never an API-key provider
const TAG = "[codex-usage-switch]"
const LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "auto"])

type Obj = Record<string, any>
export type Assessment = { state: "ok" | "low" | "unknown"; detail: string; recovered?: boolean }
export type Target = { selector: string; provider: string; id: string; thinking: string | undefined }
export type State = { lastModel?: string; manual: boolean; switched?: { from: string; to: string }; latched: boolean; said: readonly string[] }
export type Action =
  | { type: "none" }
  | { type: "say"; line: string }
  | { type: "switch"; target: Target; line: string }
  | { type: "back"; to: string; line: string }

export const newState = (): State => ({ manual: false, latched: false, said: [] })

const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v)
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined)
const round = (v: number) => Math.round(v * 1e6) / 1e6
const show = (v: number) => `${Math.round(v * 10) / 10}%`

// Percent left in one limit row, or undefined. Whole percents come from `used` so 20 stays exactly 20.
function leftPct(limit: Obj): number | undefined {
  const a = limit?.amount
  if (!isObj(a)) return undefined
  if (a.unit === "percent" && num(a.used) !== undefined && (a.limit === undefined || a.limit === 100)) return round(100 - (a.used as number))
  const rf = num(a.remainingFraction)
  if (rf !== undefined) return round(rf * 100)
  const uf = num(a.usedFraction)
  return uf === undefined ? undefined : round((1 - uf) * 100)
}

const windowOf = (limit: Obj): string | undefined => (typeof limit?.window?.id === "string" ? limit.window.id : limit?.scope?.windowId)

// The percent left in the named window of one report: the lowest shared row, ignoring rows for one model tier,
// rows whose window already reset (the number is out of date) and anything unreadable.
function windowLeft(report: Obj, windowId: string, now: number): number | undefined {
  if (!Array.isArray(report.limits)) return undefined
  let best: number | undefined
  for (const limit of report.limits) {
    if (!isObj(limit) || windowOf(limit) !== windowId) continue
    if (limit.scope?.tier !== undefined || limit.scope?.modelId !== undefined) continue
    const reset = num(limit.window?.resetsAt)
    if (reset !== undefined && reset <= now) continue
    const left = leftPct(limit)
    if (left !== undefined && (best === undefined || left < best)) best = left
  }
  return best
}

const fresh = (r: Obj, now: number) => isObj(r) && typeof r.fetchedAt === "number" && now - r.fetchedAt <= THRESHOLDS.maxAgeMs

export function assessCodex(reports: readonly Obj[] | undefined, now: number): Assessment {
  const rows = (Array.isArray(reports) ? reports : []).filter((r) => isObj(r) && r.provider === CODEX_PROVIDER).map((r) => {
    if (!fresh(r, now)) return { state: "unknown" as const, l5: undefined, l7: undefined }
    const l5 = windowLeft(r, "5h", now)
    const l7 = windowLeft(r, "7d", now)
    const low = (l5 !== undefined && l5 <= THRESHOLDS.fiveHourMinLeft) || (l7 !== undefined && l7 <= THRESHOLDS.sevenDayMinLeft)
    const state = low ? ("low" as const) : l5 !== undefined && l7 !== undefined ? ("ok" as const) : ("unknown" as const)
    return { state, l5, l7 }
  })
  const text = (r: { l5?: number; l7?: number }, only?: "low") =>
    [
      r.l5 !== undefined && (!only || r.l5 <= THRESHOLDS.fiveHourMinLeft) ? `5h ${show(r.l5)} left` : undefined,
      r.l7 !== undefined && (!only || r.l7 <= THRESHOLDS.sevenDayMinLeft) ? `7d ${show(r.l7)} left` : undefined,
    ].filter(Boolean).join(", ")
  const ok = rows.find((r) => r.state === "ok")
  if (ok) {
    const recovered = rows.some((r) => r.state === "ok" && r.l5! > THRESHOLDS.fiveHourMinLeft + THRESHOLDS.margin && r.l7! > THRESHOLDS.sevenDayMinLeft + THRESHOLDS.margin)
    return { state: "ok", detail: text(ok), recovered }
  }
  if (rows.length === 0 || rows.some((r) => r.state === "unknown")) return { state: "unknown", detail: "" }
  return { state: "low", detail: text(rows[0], "low") }
}

export function assessClaude(reports: readonly Obj[] | undefined, now: number): Assessment {
  const rows = (Array.isArray(reports) ? reports : []).filter((r) => isObj(r) && r.provider === "anthropic" && fresh(r, now)).map((r) => {
    const lefts: string[] = []
    let known = false
    let low = false
    for (const limit of Array.isArray(r.limits) ? r.limits : []) {
      if (!isObj(limit) || limit.scope?.tier !== undefined || limit.scope?.modelId !== undefined) continue
      const reset = num(limit.window?.resetsAt)
      if (reset !== undefined && reset <= now) continue
      const left = leftPct(limit)
      if (left === undefined) continue
      known = true
      if (left <= THRESHOLDS.claudeMinLeft) {
        low = true
        lefts.push(`${windowOf(limit) ?? "window"} ${show(left)} left`)
      }
    }
    return { state: !known ? ("unknown" as const) : low ? ("low" as const) : ("ok" as const), detail: lefts.join(", ") }
  })
  const ok = rows.find((r) => r.state === "ok")
  if (ok) return { state: "ok", detail: "" }
  const low = rows.find((r) => r.state === "low")
  return low ? { state: "low", detail: low.detail } : { state: "unknown", detail: "" }
}

export function parseSelector(raw: string): Target | undefined {
  const m = /^([^/\s]+)\/(.+)$/.exec(raw.trim())
  if (!m) return undefined
  const cut = m[2].lastIndexOf(":")
  const level = cut > 0 ? m[2].slice(cut + 1) : undefined
  const hasLevel = level !== undefined && LEVELS.has(level)
  return { selector: raw.trim(), provider: m[1], id: hasLevel ? m[2].slice(0, cut) : m[2], thinking: hasLevel ? level : undefined }
}

// The first entry of the model's configured fallback chain that is a Claude subscription model.
export function chainTarget(chains: unknown, model: string): Target | undefined {
  const list = isObj(chains) ? chains[model] : undefined
  if (!Array.isArray(list)) return undefined
  for (const entry of list) {
    const t = typeof entry === "string" ? parseSelector(entry) : undefined
    if (t && TARGET_PROVIDERS.includes(t.provider)) return t
  }
  return undefined
}

const said = (s: State, key: string) => s.said.includes(key)
const withSaid = (s: State, key: string): State => ({ ...s, said: [...s.said, key] })

// Updates the "Codex is low" latch from fresh reports. It sets on low and clears only once Codex is above
// threshold + margin in both windows, so a value hovering at the line cannot flap.
export function evaluate(state: State, reports: readonly Obj[], now: number) {
  const codex = assessCodex(reports, now)
  const claude = assessClaude(reports, now)
  let latched = state.latched
  if (codex.state === "low") latched = true
  else if (codex.state === "ok" && codex.recovered) latched = false
  return { state: latched === state.latched ? state : { ...state, latched, said: latched ? state.said : [] }, codex, claude }
}

// One check at a prompt boundary. `model` is "provider/id" without a thinking level; `chain` is that model's
// configured fallback list. Returns the next state and what the wiring should do. After a successful switch
// the wiring sets `lastModel` to the model it set; on failure it keeps the previous state.
export function step(state: State, input: { model: string; reports: readonly Obj[]; chain?: unknown; now: number }): { state: State; action: Action } {
  const { model, reports, now } = input
  let s: State = state
  if (s.lastModel !== undefined && model !== s.lastModel) s = { ...s, manual: true, switched: undefined }
  s = { ...s, lastModel: s.lastModel ?? model }
  const ev = evaluate(s, reports, now)
  s = ev.state
  const isCodex = model.startsWith(`${CODEX_PROVIDER}/`)

  if (s.manual) {
    if (isCodex && s.latched && ev.codex.state === "low" && !said(s, "manual")) {
      return { state: withSaid(s, "manual"), action: { type: "say", line: `${TAG} Codex is low (${ev.codex.detail}); keeping ${model} because you picked it.` } }
    }
    return { state: s, action: { type: "none" } }
  }

  if (s.switched && model === s.switched.to) {
    if (s.latched) return { state: s, action: { type: "none" } }
    const to = s.switched.from
    return { state: { ...s, switched: undefined, said: [] }, action: { type: "back", to, line: `${TAG} Codex has recovered (${ev.codex.detail}): back to ${to}.` } }
  }

  if (!isCodex || !s.latched) return { state: s, action: { type: "none" } }

  if (ev.claude.state === "low") {
    if (said(s, "claude-low")) return { state: s, action: { type: "none" } }
    return { state: withSaid(s, "claude-low"), action: { type: "say", line: `${TAG} Codex is low (${ev.codex.detail}) but Claude is also low (${ev.claude.detail}); staying on Codex.` } }
  }
  if (ev.claude.state !== "ok") return { state: s, action: { type: "none" } }

  const target = chainTarget({ [model]: input.chain }, model)
  if (!target) {
    if (said(s, "no-target")) return { state: s, action: { type: "none" } }
    return { state: withSaid(s, "no-target"), action: { type: "say", line: `${TAG} Codex is low (${ev.codex.detail}) but ${model} has no Claude fallback in retry.fallbackChains; staying on Codex.` } }
  }
  const line = `${TAG} Codex is low (${ev.codex.detail}): moved to ${target.selector}. Moves back above ${THRESHOLDS.fiveHourMinLeft + THRESHOLDS.margin}% (5h) and ${THRESHOLDS.sevenDayMinLeft + THRESHOLDS.margin}% (7d).`
  return { state: { ...s, switched: { from: model, to: `${target.provider}/${target.id}` } }, action: { type: "switch", target, line } }
}

// Expands role aliases (`@role`, `pi/role`, nested) in an agent's model list into concrete selectors, in order.
// A role may itself hold a comma list. An unknown or circular role is kept as written.
export function expandPatterns(patterns: readonly string[], roles: Record<string, unknown> | undefined): string[] {
  const out: string[] = []
  const walk = (raw: string, seen: readonly string[]) => {
    for (const part of raw.split(",").map((p) => p.trim()).filter(Boolean)) {
      const alias = part.split(":", 1)[0]
      const role = alias.startsWith("@") ? alias.slice(1) : alias.startsWith("pi/") ? alias.slice(3) : undefined
      const value = role !== undefined && roles ? roles[role] : undefined
      if (role === undefined || typeof value !== "string" || !value.trim() || seen.includes(role)) {
        out.push(part)
        continue
      }
      const suffix = part.slice(alias.length) // a ":high" on the alias applies when the role has none
      const before = out.length
      walk(value, [...seen, role])
      if (suffix) for (let i = before; i < out.length; i++) if (!/:[a-z]+$/.test(out[i]) || !LEVELS.has(out[i].split(":").pop()!)) out[i] += suffix
    }
  }
  for (const p of patterns) if (typeof p === "string") walk(p, [])
  return out
}

// For a subagent about to start: when its first model (roles resolved through the active modelRoles) is a
// Codex model and Codex is low, the Claude target to use instead, or undefined to keep it. The agent's own
// next Claude entry wins (the agent author's stated choice); the model's fallback chain is the backup.
export function subagentChoice(state: State, input: { patterns: readonly string[]; roles?: Record<string, unknown>; reports: readonly Obj[]; chains: unknown; now: number }): { state: State; target?: Target; source?: "agent role" | "fallback chain"; line?: string } {
  const list = expandPatterns(input.patterns ?? [], input.roles)
  const parsed = list[0] ? parseSelector(list[0]) : undefined
  if (!parsed || parsed.provider !== CODEX_PROVIDER) return { state }
  const key = `${parsed.provider}/${parsed.id}`
  const ev = evaluate(state, input.reports, input.now)
  if (!ev.state.latched || ev.claude.state !== "ok") return { state: ev.state }
  const own = list.slice(1).map(parseSelector).find((t) => t && TARGET_PROVIDERS.includes(t.provider))
  const target = own ?? chainTarget(input.chains, key)
  if (!target) return { state: ev.state }
  const source = own ? "agent role" : "fallback chain"
  if (said(ev.state, "subagent")) return { state: ev.state, target, source }
  return {
    state: withSaid(ev.state, "subagent"),
    target,
    source,
    line: `${TAG} Codex is low (${ev.codex.detail}): new subagents run on ${target.selector} (${source}) until it recovers.`,
  }
}
