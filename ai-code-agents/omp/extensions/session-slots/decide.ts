// Pure logic for the session-slots extension: what each of the four slots runs on right now and its Claude
// backup, as plain rows and one block of screen text. Nothing here reads files, the network or omp state; the
// wiring in index.ts passes the roles, fallback chains, usage reports and clock in. The Codex-reserve decision
// and the Claude-target choice are codex-usage-switch's own (evaluate, pickTarget, slotAgentLine), not a second copy.
import { formatLocalTime } from "../codex-guard/state.ts"
import { CODEX_PROVIDER, DEFAULT_THRESHOLDS, chainTarget, codexExhausted, evaluate, expandPatterns, newState, parseSelector, pickTarget, slotAgentLine, SLOT_ROLE, type Slot, type Thresholds } from "../codex-usage-switch/decide.ts"

type Obj = Record<string, any>
export type Row = {
  slot: string
  role: string
  configured?: string // what the slot is set to (the session's actual model for the orchestrator)
  current?: string // what it runs on now; undefined when the slot is not set
  backup?: string // the Claude model the switch moves this slot to: a normal agent's own next Claude role, else the first anthropic/ entry in the model's retry.fallbackChains
  note?: string
}

// Slot -> role. The orchestrator is the session's own model, so its role is only the fallback.
const SLOTS: readonly { slot: string; role: string; key: Slot }[] = [
  { slot: "Orchestrator", role: "default", key: "orchestrator" },
  { slot: "High", role: "sub-deep", key: "high" },
  { slot: "Mid", role: "sub-work", key: "mid" },
  { slot: "Low", role: "sub-small", key: "other" },
]

const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v)

export function buildRows(input: { model?: string; agentLines?: Record<string, string>; roles?: Record<string, unknown>; chains?: unknown; reports?: readonly Obj[]; now: number; thresholds?: Thresholds; slotThresholds?: Partial<Record<Slot, Thresholds>>; guardOff?: boolean }): Row[] {
  const roles = isObj(input.roles) ? input.roles : {}
  const reports = Array.isArray(input.reports) ? input.reports : []
  return SLOTS.map(({ slot, role, key: slotKey }) => {
    const th = input.slotThresholds?.[slotKey] ?? input.thresholds ?? DEFAULT_THRESHOLDS
    const raw = slot === "Orchestrator" && input.model ? input.model : roles[role]
    const first = typeof raw === "string" ? raw.split(",")[0].trim() : ""
    if (!first) return { slot, role }
    const sel = parseSelector(first)
    if (!sel) return { slot, role, configured: first, current: first }
    // The same choice the spawn hook makes (pickTarget over the agent's expanded model list). An agent of that
    // slot that declares other roles may get a different target; this shows the slot's normal agent.
    // The slot's agent line comes from the real agent files; with none, the role's own model and its chain.
    const slotRole = SLOT_ROLE[slotKey]
    const declared = slotAgentLine(slotKey, input.agentLines) ?? (slotRole ? [`@${slotRole}`] : undefined)
    const expanded = declared ? expandPatterns(declared, roles) : []
    const target = sel.provider === CODEX_PROVIDER ? pickTarget(expanded.length ? expanded : [first], input.chains).target : chainTarget(input.chains, `${sel.provider}/${sel.id}`)
    const row: Row = { slot, role, configured: first, current: first, backup: target?.selector }
    if (sel.provider !== CODEX_PROVIDER) return row
    // Guard off: Codex is used until it is out, so the row keeps Codex unless a report shows it is really out.
    if (input.guardOff && !codexExhausted(reports, input.now, th)) return row
    if (th.enabled === false) return { ...row, note: "pre-emptive switch is off for this slot" }
    const ev = evaluate(newState(), reports, input.now, th)
    if (ev.codex.state === "unknown") return { ...row, note: "usage unknown" }
    if (!ev.state.latched) return row
    if (!target) return { ...row, note: `Codex at its reserve (${ev.codex.detail}) but no Claude backup; staying on Codex` }
    if (ev.claude.state === "low") return { ...row, note: `Codex at its reserve (${ev.codex.detail}) but Claude is low too (${ev.claude.detail}); staying on Codex` }
    if (ev.claude.state !== "ok") return { ...row, note: `Codex at its reserve (${ev.codex.detail}); Claude usage unknown, staying on Codex` }
    return { ...row, current: target.selector, note: `Codex at its reserve (${ev.codex.detail}), so it runs on Claude` }
  })
}

export function formatScreen(rows: readonly Row[], opts: { guardOffUntil?: number; reserveLifted?: boolean } = {}): string {
  const width = Math.max(...rows.map((r) => r.slot.length))
  const lines = rows.map((r) => {
    const head = `${r.slot.padEnd(width)}  `
    if (!r.current) return `${head}not set (role ${r.role})`
    const backup = r.backup ? `backup ${r.backup}` : r.current.startsWith("anthropic/") ? "Claude already" : "no Claude backup"
    return `${head}${r.current}  [${backup}]${r.note ? `  - ${r.note}` : ""}`
  })
  const header = opts.guardOffUntil === undefined ? [] : [`ChatGPT guard: off until ${formatLocalTime(opts.guardOffUntil)}, ${opts.reserveLifted === false ? "but omp's own 10% reserve is not lifted in this session and can still move ChatGPT early" : "using it until it runs out"}`, ""]
  return [...header, ...lines, "", "Keep these for this session?"].join("\n")
}

// Why the prompt is not shown, or undefined when it should be. Headless (print/rpc) sessions have no UI,
// subagents never prompt, and a session with history is a resume or reload.
export function skipReason(input: { hasUI: boolean; isSub: boolean; hasHistory: boolean; env: Record<string, string | undefined> }): string | undefined {
  if (input.env.OMP_SESSION_SLOTS === "off") return "switched off"
  if (input.isSub) return "subagent"
  if (!input.hasUI) return "no UI"
  if (input.hasHistory) return "resumed session"
  return undefined
}
