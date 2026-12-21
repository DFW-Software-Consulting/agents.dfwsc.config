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

// The thresholds in force: THRESHOLDS plus a separate return margin per window. resolveThresholds builds one
// from the `codexUsageSwitch` section of config.yml; DEFAULT_THRESHOLDS is today's behaviour.
export type Thresholds = {
  fiveHourMinLeft: number
  sevenDayMinLeft: number
  fiveHourMargin: number
  sevenDayMargin: number
  claudeMinLeft: number
  maxAgeMs: number
  enabled?: boolean // false: this slot is never switched ahead of time (omp's own fallback chain still applies)
}
export const DEFAULT_THRESHOLDS: Thresholds = Object.freeze({
  fiveHourMinLeft: THRESHOLDS.fiveHourMinLeft,
  sevenDayMinLeft: THRESHOLDS.sevenDayMinLeft,
  fiveHourMargin: THRESHOLDS.margin,
  sevenDayMargin: THRESHOLDS.margin,
  claudeMinLeft: THRESHOLDS.claudeMinLeft,
  maxAgeMs: THRESHOLDS.maxAgeMs,
})

const pct = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 100

// Config keys (percent left, 0-100): fiveHourTrigger / fiveHourReturn and sevenDayTrigger / sevenDayReturn.
// Codex moves to Claude at or under a trigger and moves back above its return. A missing trigger or return
// takes the default (a trigger alone gets a return 5 above it). Any invalid pair (not a number, outside
// 0-100, return below trigger) falls back to the defaults for that window and adds to one warning.
export function resolveThresholds(raw: unknown): { thresholds: Thresholds; warning?: string } {
  if (raw === undefined || raw === null) return { thresholds: DEFAULT_THRESHOLDS }
  if (!isObj(raw)) return { thresholds: DEFAULT_THRESHOLDS, warning: `${TAG} codexUsageSwitch in config.yml is not a mapping; using the default thresholds (20% 5h, 10% 7d).` }
  const bad: string[] = []
  const pair = (name: string, trigKey: string, retKey: string, defTrig: number, defMargin: number) => resolvePair(raw, name, trigKey, retKey, defTrig, defMargin, bad)
  const five = pair("5-hour", "fiveHourTrigger", "fiveHourReturn", DEFAULT_THRESHOLDS.fiveHourMinLeft, DEFAULT_THRESHOLDS.fiveHourMargin)
  const seven = pair("7-day", "sevenDayTrigger", "sevenDayReturn", DEFAULT_THRESHOLDS.sevenDayMinLeft, DEFAULT_THRESHOLDS.sevenDayMargin)
  const thresholds: Thresholds = { ...DEFAULT_THRESHOLDS, fiveHourMinLeft: five.min, fiveHourMargin: five.margin, sevenDayMinLeft: seven.min, sevenDayMargin: seven.margin }
  const warning = bad.length ? `${TAG} invalid ${bad.join(" and ")} threshold in config.yml (codexUsageSwitch: numbers 0-100, return not below trigger); using the defaults for ${bad.length === 2 ? "both" : "it"}.` : undefined
  return { thresholds, warning }
}


// One window's trigger/return pair from `src`; an invalid pair adds `name` to `bad` and returns the fallback.
function resolvePair(src: Obj, name: string, trigKey: string, retKey: string, defTrig: number, defMargin: number, bad: string[]) {
  const t = src[trigKey]
  const r = src[retKey]
  if (t === undefined && r === undefined) return { min: defTrig, margin: defMargin }
  const trig = t === undefined ? defTrig : t
  const ret = r === undefined ? (pct(trig) ? Math.min(100, trig + defMargin) : undefined) : r
  if (!pct(trig) || !pct(ret) || ret < trig) {
    bad.push(name)
    return { min: defTrig, margin: defMargin }
  }
  return { min: trig, margin: round(ret - trig) }
}

export type Slot = "orchestrator" | "high" | "mid" | "other"
// Staggered defaults (percent left, 5-hour / 7-day trigger): mid switches first, the orchestrator last. "other"
// is a Codex subagent with no known slot role and keeps the original 20/10.
export const SLOT_DEFAULTS: Readonly<Record<Slot, { five: number; seven: number }>> = Object.freeze({
  mid: { five: 30, seven: 20 },
  high: { five: 25, seven: 15 },
  orchestrator: { five: 20, seven: 10 },
  other: { five: 20, seven: 10 },
})
const ROLE_SLOT: Record<string, Slot> = { "sub-work": "mid", "sub-deep": "high" }

const bareRole = (v: string): string | undefined => {
  const head = v.split(",")[0].trim().split(":", 1)[0]
  return head.startsWith("@") ? head.slice(1) : head.startsWith("pi/") ? head.slice(3) : head || undefined
}

// The slot a subagent spawn belongs to. omp's before_subagent_spawn event carries the declared role, bare, in
// `modelRole` ("sub-work"; the first role of the winning model source that is set), while `patterns` already
// holds the resolved model ids, so the role is read from `modelRole` first. `patterns` is only a fallback for
// the one case where an alias survives in it (the role is not set). The slot is never inferred from the model id:
// two roles can share one model, and a per-call model has no role (modelRole undefined, patterns a concrete id).
export function slotOf(event: { modelRole?: unknown; patterns?: unknown } | undefined): Slot {
  const declared = typeof event?.modelRole === "string" ? bareRole(event.modelRole) : undefined
  if (declared !== undefined) return ROLE_SLOT[declared] ?? "other"
  const first = (Array.isArray(event?.patterns) ? (event!.patterns as unknown[]) : []).find((p): p is string => typeof p === "string" && !!p.trim())
  const head = first?.split(",")[0].trim().split(":", 1)[0] ?? ""
  const role = head.startsWith("@") ? head.slice(1) : head.startsWith("pi/") ? head.slice(3) : undefined
  return (role !== undefined && ROLE_SLOT[role]) || "other"
}

// The role each subagent slot is named for (the orchestrator has none).
export const SLOT_ROLE: Readonly<Partial<Record<Slot, string>>> = Object.freeze({ mid: "sub-work", high: "sub-deep", other: "sub-small" })

// The model line a slot's agents declare, from the agent files omp loads (agent name -> `model:` line): of the
// agents whose first declared role is the slot's role, the most common line; a tie goes to the line of the
// earliest agent name. Undefined when no agent declares the role or the files could not be read, which makes
// the caller use the role's own fallback chain, as the switch does for such a spawn. The session-slots screen
// uses it so the target it shows is the one the switch picks for the slot's normal agent; an agent that
// declares something else gets its own target.
export function slotAgentLine(slot: Slot, agentLines: Record<string, string> | undefined): string[] | undefined {
  const role = SLOT_ROLE[slot]
  if (!role || !isObj(agentLines)) return undefined
  const found = new Map<string, { count: number; first: string }>()
  for (const name of Object.keys(agentLines).sort()) {
    const line = agentLines[name]
    if (typeof line !== "string" || bareRole(line) !== role) continue
    const hit = found.get(line)
    if (hit) hit.count++
    else found.set(line, { count: 1, first: name })
  }
  const best = [...found.entries()].sort((x, y) => y[1].count - x[1].count || (x[1].first < y[1].first ? -1 : 1))[0]
  return best ? best[0].split(",").map((p) => p.trim()).filter(Boolean) : undefined
}

// Thresholds per slot from the `codexUsageSwitch` section. Per window, a slot's own `slots.<slot>` keys win,
// then the top-level keys (the base), then the staggered default. `slots.<slot>.enabled: false` turns the
// pre-emptive switch off for that slot. Anything invalid falls back for that window and adds to one warning.
export function resolveSlotThresholds(raw: unknown): { slots: Record<Slot, Thresholds>; warning?: string } {
  const top: Obj = isObj(raw) ? raw : {}
  const warnings: string[] = []
  if (raw !== undefined && raw !== null && !isObj(raw)) warnings.push(`${TAG} codexUsageSwitch in config.yml is not a mapping; using each slot's own default (mid 30%/20%, high 25%/15%, orchestrator and others 20%/10%).`)
  const slotsRaw = isObj(raw) ? raw.slots : undefined
  if (slotsRaw !== undefined && !isObj(slotsRaw)) warnings.push(`${TAG} codexUsageSwitch.slots in config.yml is not a mapping; using the slot defaults.`)
  const topBad: string[] = []
  const out = {} as Record<Slot, Thresholds>
  for (const slot of Object.keys(SLOT_DEFAULTS) as Slot[]) {
    const d = SLOT_DEFAULTS[slot]
    const own: Obj = isObj(slotsRaw) && slotsRaw[slot] !== undefined ? (isObj(slotsRaw[slot]) ? slotsRaw[slot] : (warnings.push(`${TAG} codexUsageSwitch.slots.${slot} in config.yml is not a mapping; using its defaults.`), {})) : {}
    // The base for this slot: a valid top-level pair, else the slot's own staggered default. An invalid top-level
    // pair never drops the slot to the plain 20/10.
    const five0 = resolvePair(top, "5-hour", "fiveHourTrigger", "fiveHourReturn", d.five, 5, topBad)
    const seven0 = resolvePair(top, "7-day", "sevenDayTrigger", "sevenDayReturn", d.seven, 5, topBad)
    const bad: string[] = []
    const five = resolvePair(own, "5-hour", "fiveHourTrigger", "fiveHourReturn", five0.min, five0.margin, bad)
    const seven = resolvePair(own, "7-day", "sevenDayTrigger", "sevenDayReturn", seven0.min, seven0.margin, bad)
    if (bad.length) {
      const used = [bad.includes("5-hour") ? `5-hour trigger ${five.min}% (back above ${round(five.min + five.margin)}%)` : "", bad.includes("7-day") ? `7-day trigger ${seven.min}% (back above ${round(seven.min + seven.margin)}%)` : ""].filter(Boolean).join(" and ")
      warnings.push(`${TAG} invalid ${bad.join(" and ")} threshold for slot ${slot} in config.yml (codexUsageSwitch.slots: numbers 0-100, return not below trigger); using ${used}.`)
    }
    let enabled = true
    if (own.enabled !== undefined) {
      if (typeof own.enabled === "boolean") enabled = own.enabled
      else warnings.push(`${TAG} invalid enabled for slot ${slot} in config.yml (true or false); keeping it on.`)
    }
    out[slot] = { ...DEFAULT_THRESHOLDS, fiveHourMinLeft: five.min, fiveHourMargin: five.margin, sevenDayMinLeft: seven.min, sevenDayMargin: seven.margin, enabled }
  }
  if (topBad.length) warnings.unshift(`${TAG} invalid ${[...new Set(topBad)].join(" and ")} threshold at the top level of codexUsageSwitch in config.yml (numbers 0-100, return not below trigger); using each slot's own default for it (mid 30%/20%, high 25%/15%, orchestrator and others 20%/10%).`)
  return { slots: out, warning: warnings.length ? warnings.join(" ") : undefined }
}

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

// Codex is really out: a fresh report shows 0% left (or less) in a shared 5-hour or 7-day window. Used by the
// guard switch: with the guard off nothing moves a Codex slot early, but a parent the guard had already moved to
// Claude stays there while Codex is out.
export function codexExhausted(reports: readonly Obj[] | undefined, now: number, th: Thresholds = DEFAULT_THRESHOLDS): boolean {
  return (Array.isArray(reports) ? reports : []).some((r) => isObj(r) && r.provider === CODEX_PROVIDER && fresh(r, now, th) && ["5h", "7d"].some((w) => { const left = windowLeft(r, w, now); return left !== undefined && left <= 0 }))
}

const fresh = (r: Obj, now: number, th: Thresholds = DEFAULT_THRESHOLDS) => isObj(r) && typeof r.fetchedAt === "number" && now - r.fetchedAt <= th.maxAgeMs

export function assessCodex(reports: readonly Obj[] | undefined, now: number, th: Thresholds = DEFAULT_THRESHOLDS): Assessment {
  const rows = (Array.isArray(reports) ? reports : []).filter((r) => isObj(r) && r.provider === CODEX_PROVIDER).map((r) => {
    if (!fresh(r, now, th)) return { state: "unknown" as const, l5: undefined, l7: undefined }
    const l5 = windowLeft(r, "5h", now)
    const l7 = windowLeft(r, "7d", now)
    const low = (l5 !== undefined && l5 <= th.fiveHourMinLeft) || (l7 !== undefined && l7 <= th.sevenDayMinLeft)
    const state = low ? ("low" as const) : l5 !== undefined && l7 !== undefined ? ("ok" as const) : ("unknown" as const)
    return { state, l5, l7 }
  })
  const text = (r: { l5?: number; l7?: number }, only?: "low") =>
    [
      r.l5 !== undefined && (!only || r.l5 <= th.fiveHourMinLeft) ? `5h ${show(r.l5)} left` : undefined,
      r.l7 !== undefined && (!only || r.l7 <= th.sevenDayMinLeft) ? `7d ${show(r.l7)} left` : undefined,
    ].filter(Boolean).join(", ")
  const ok = rows.find((r) => r.state === "ok")
  if (ok) {
    const recovered = rows.some((r) => r.state === "ok" && r.l5! > th.fiveHourMinLeft + th.fiveHourMargin && r.l7! > th.sevenDayMinLeft + th.sevenDayMargin)
    return { state: "ok", detail: text(ok), recovered }
  }
  if (rows.length === 0 || rows.some((r) => r.state === "unknown")) return { state: "unknown", detail: "" }
  return { state: "low", detail: text(rows[0], "low") }
}

export function assessClaude(reports: readonly Obj[] | undefined, now: number, th: Thresholds = DEFAULT_THRESHOLDS): Assessment {
  const rows = (Array.isArray(reports) ? reports : []).filter((r) => isObj(r) && r.provider === "anthropic" && fresh(r, now, th)).map((r) => {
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
      if (left <= th.claudeMinLeft) {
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
export function evaluate(state: State, reports: readonly Obj[], now: number, th: Thresholds = DEFAULT_THRESHOLDS) {
  const codex = assessCodex(reports, now, th)
  const claude = assessClaude(reports, now, th)
  let latched = state.latched
  if (codex.state === "low") latched = true
  else if (codex.state === "ok" && codex.recovered) latched = false
  return { state: latched === state.latched ? state : { ...state, latched, said: latched ? state.said : [] }, codex, claude }
}

// One check at a prompt boundary. `model` is "provider/id" without a thinking level; `chain` is that model's
// configured fallback list. Returns the next state and what the wiring should do. After a successful switch
// the wiring sets `lastModel` to the model it set; on failure it keeps the previous state.
export function step(state: State, input: { model: string; reports: readonly Obj[]; chain?: unknown; now: number; thresholds?: Thresholds; guardOff?: boolean }): { state: State; action: Action } {
  const { model, reports, now } = input
  const th = input.thresholds ?? DEFAULT_THRESHOLDS
  let s: State = state
  if (s.lastModel !== undefined && model !== s.lastModel) s = { ...s, manual: true, switched: undefined }
  s = { ...s, lastModel: s.lastModel ?? model }
  const ev = evaluate(s, reports, now, th)
  s = ev.state
  const isCodex = model.startsWith(`${CODEX_PROVIDER}/`)

  if (input.guardOff) {
    // Guard off: nothing moves early. A parent the guard moved to Claude goes back unless Codex is really out.
    if (!s.manual && s.switched && model === s.switched.to && !codexExhausted(reports, now, th)) {
      const to = s.switched.from
      return { state: { ...s, switched: undefined, said: [] }, action: { type: "back", to, line: `${TAG} ChatGPT guard is off: back to ${to}.` } }
    }
    return { state: s, action: { type: "none" } }
  }
  if (th.enabled === false && !(s.switched && model === s.switched.to)) return { state: s, action: { type: "none" } }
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
  const line = `${TAG} Codex is low (${ev.codex.detail}): moved to ${target.selector}. Moves back above ${th.fiveHourMinLeft + th.fiveHourMargin}% (5h) and ${th.sevenDayMinLeft + th.sevenDayMargin}% (7d).`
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

// The Claude target a Codex subagent moves to: the agent's own next Claude entry wins (the agent author's stated
// choice), the first Claude entry of the model's retry.fallbackChains is the backup. `list` is the agent's
// expanded model list, Codex model first. The spawn hook and the session-slots screen both choose through this.
export function pickTarget(list: readonly string[], chains: unknown): { target?: Target; source?: "agent role" | "fallback chain" } {
  const first = list[0] ? parseSelector(list[0]) : undefined
  if (!first) return {}
  const own = list.slice(1).map(parseSelector).find((t): t is Target => !!t && TARGET_PROVIDERS.includes(t.provider))
  if (own) return { target: own, source: "agent role" }
  const target = chainTarget(chains, `${first.provider}/${first.id}`)
  return target ? { target, source: "fallback chain" } : {}
}

// For a subagent about to start: when its first model (roles resolved through the active modelRoles) is a
// Codex model and Codex is low, the Claude target to use instead, or undefined to keep it. The agent's own
// next Claude entry wins (the agent author's stated choice); the model's fallback chain is the backup.
export function subagentChoice(state: State, input: { patterns: readonly string[]; roles?: Record<string, unknown>; reports: readonly Obj[]; chains: unknown; now: number; thresholds?: Thresholds; guardOff?: boolean }): { state: State; target?: Target; source?: "agent role" | "fallback chain"; line?: string } {
  const list = expandPatterns(input.patterns ?? [], input.roles)
  const parsed = list[0] ? parseSelector(list[0]) : undefined
  if (!parsed || parsed.provider !== CODEX_PROVIDER) return { state }
  const key = `${parsed.provider}/${parsed.id}`
  const th = input.thresholds ?? DEFAULT_THRESHOLDS
  if (th.enabled === false || input.guardOff) return { state }
  const ev = evaluate(state, input.reports, input.now, th)
  if (!ev.state.latched || ev.claude.state !== "ok") return { state: ev.state }
  const { target, source } = pickTarget(list, input.chains)
  if (!target || !source) return { state: ev.state }
  if (said(ev.state, "subagent")) return { state: ev.state, target, source }
  return {
    state: withSaid(ev.state, "subagent"),
    target,
    source,
    line: `${TAG} Codex is low (${ev.codex.detail}): new subagents run on ${target.selector} (${source}) until it recovers.`,
  }
}
