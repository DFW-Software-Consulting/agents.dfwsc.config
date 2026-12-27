export type StandbyReport = { remaining: number; resetsAt?: number; fetchedAt: number }
export type StandbyStatus = { enabled: boolean; state: "off" | "ready" | "standby" | "unknown"; remaining?: number; resetsAt?: number; countdown?: string }
export type ControllerDeps = { now?: () => number; read?: (signal?: AbortSignal) => Promise<StandbyReport | undefined>; pollMs?: number; maxPollMs?: number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> }
const DEFAULT_POLL = 30_000
const DEFAULT_MAX_POLL = 5 * 60_000
const MIN_REMAINING = 10
const ADMISSION_TTL = 30_000
const abortError = () => Object.assign(new Error("Codex Standby wait cancelled"), { name: "AbortError" })
const countdown = (ms: number): string => { const s = Math.max(0, Math.ceil(ms / 1000)); const h = Math.floor(s / 3600); const m = Math.floor((s % 3600) / 60); const sec = s % 60; return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` }
const defaultSleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  if (signal?.aborted) return reject(abortError())
  const timer = setTimeout(resolve, Math.max(0, ms))
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(abortError()) }, { once: true })
})

export class StandbyController {
  enabled = false
  private readonly now: () => number
  private readonly read: (signal?: AbortSignal) => Promise<StandbyReport | undefined>
  private readonly pollMs: number
  private readonly maxPollMs: number
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  private stopped = false
  private loop?: Promise<void>
  private gate?: Promise<void>
  private openGate?: () => void
  private rejectGate?: (reason?: unknown) => void
  private last?: StandbyReport
  private lastReadAt = -Infinity
  private generation = 0
  private refreshInFlight?: Promise<StandbyReport | undefined>
  private loopAbort?: AbortController

  constructor(deps: ControllerDeps = {}) { this.now = deps.now ?? Date.now; this.read = deps.read ?? (async () => undefined); this.pollMs = Math.max(1, deps.pollMs ?? DEFAULT_POLL); this.maxPollMs = Math.max(this.pollMs, deps.maxPollMs ?? DEFAULT_MAX_POLL); this.sleep = deps.sleep ?? defaultSleep }
  private async refresh(signal?: AbortSignal): Promise<StandbyReport | undefined> {
    if (this.refreshInFlight) return this.refreshInFlight
    const generation = this.generation
    const startedAt = this.now()
    this.refreshInFlight = (async () => { try { const report = await this.read(signal); const valid = report && Number.isFinite(report.remaining) && report.remaining >= 0 && report.remaining <= 100 && Number.isFinite(report.fetchedAt) ? report : undefined; if (generation === this.generation && this.enabled && !this.stopped) { this.last = valid; this.lastReadAt = startedAt }; return valid } catch { if (generation === this.generation && this.enabled && !this.stopped) this.last = undefined; return undefined } })()
    try { return await this.refreshInFlight } finally { this.refreshInFlight = undefined }
  }
  private startLoop(initial?: StandbyReport): void {
    if (this.loop) return
    const generation = this.generation
    const loopAbort = new AbortController()
    this.loopAbort = loopAbort
    this.loop = (async () => { let delay = this.pollMs; let report = initial; while (generation === this.generation && this.enabled && !this.stopped) { report ??= await this.refresh(); if (generation !== this.generation || !this.enabled || this.stopped || (report && report.remaining > MIN_REMAINING)) break; const until = report?.resetsAt !== undefined && report.resetsAt > this.now() ? report.resetsAt - this.now() : undefined; await this.sleep(Math.min(delay, until ?? this.maxPollMs), loopAbort.signal); report = undefined; delay = Math.min(this.maxPollMs, delay * 2) } if (generation !== this.generation) return; this.loop = undefined; this.openGate?.(); this.openGate = undefined; this.rejectGate = undefined; this.gate = undefined })().catch(() => { if (generation !== this.generation) return; this.loop = undefined; this.openGate?.(); this.openGate = undefined; this.rejectGate = undefined; this.gate = undefined })
  }
  async beforeAttempt(signal?: AbortSignal): Promise<void> {
    if (!this.enabled || this.stopped) return
    const cached = this.last
    const reusable = cached && !this.refreshInFlight && cached.remaining > MIN_REMAINING && this.now() - this.lastReadAt >= 0 && this.now() - this.lastReadAt < ADMISSION_TTL && (cached.resetsAt === undefined || cached.resetsAt > this.now())
    const report = reusable ? cached : await this.refresh(signal)
    if (!this.enabled || this.stopped || (report && report.remaining > MIN_REMAINING)) return
    if (!this.gate) { const pending = Promise.withResolvers<void>(); this.gate = pending.promise; this.openGate = pending.resolve; this.rejectGate = pending.reject; this.startLoop(report) }
    const gate = this.gate
    if (signal?.aborted) throw abortError()
    if (!gate) return
    const pending = Promise.withResolvers<void>(); const cancel = () => pending.reject(abortError()); signal?.addEventListener("abort", cancel, { once: true }); gate.then(() => { signal?.removeEventListener("abort", cancel); pending.resolve() }, pending.reject); await pending.promise
  }
  async refreshStatus(signal?: AbortSignal): Promise<StandbyStatus> { if (this.enabled && !this.stopped) await this.refresh(signal); return this.status() }
  setEnabled(value: boolean): void { if (this.stopped || this.enabled === value) return; this.generation++; this.loopAbort?.abort(); this.loopAbort = undefined; this.enabled = value; this.loop = undefined; if (!value) { this.openGate?.(); this.openGate = undefined; this.rejectGate = undefined; this.gate = undefined; this.last = undefined; this.lastReadAt = -Infinity } }
  status(): StandbyStatus { if (!this.enabled) return { enabled: false, state: "off" }; const report = this.last; if (!report) return { enabled: true, state: "unknown" }; if (report.remaining <= MIN_REMAINING) return { enabled: true, state: "standby", remaining: report.remaining, resetsAt: report.resetsAt, countdown: report.resetsAt && report.resetsAt > this.now() ? countdown(report.resetsAt - this.now()) : undefined }; return { enabled: true, state: "ready", remaining: report.remaining, resetsAt: report.resetsAt } }
  shutdown(): void { this.generation++; this.stopped = true; this.enabled = false; this.loopAbort?.abort(); this.loopAbort = undefined; this.rejectGate?.(abortError()); this.openGate = undefined; this.rejectGate = undefined; this.gate = undefined; this.loop = undefined }
}
export const formatStatus = (status: StandbyStatus): string => status.state === "off" ? "Codex Standby: off" : status.state === "unknown" ? "Codex Standby: on (usage unavailable; waiting safely)" : status.state === "ready" ? `Codex Standby: on (${status.remaining}% remaining)` : `Codex Standby: on — standby (${status.remaining}% remaining${status.countdown ? `, resets in ${status.countdown}` : ", reset time unknown"})`
