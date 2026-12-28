import { defaultReports } from "../codex-usage-switch/index.ts"

export type StandbyUsage = { remaining: number; resetsAt?: number; fetchedAt: number }
const CODEX = "openai-codex"
const number = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) ? v : undefined
const windowId = (row: any): string | undefined => row?.window?.id ?? row?.scope?.windowId
const left = (row: any): number | undefined => {
  const amount = row?.amount
  if (amount?.unit === "percent" && number(amount.used) !== undefined) return Math.max(0, Math.min(100, 100 - amount.used))
  if (number(amount?.remainingFraction) !== undefined) return Math.max(0, Math.min(100, amount.remainingFraction * 100))
  if (number(amount?.usedFraction) !== undefined) return Math.max(0, Math.min(100, (1 - amount.usedFraction) * 100))
  return undefined
}

// Read only the latest private Codex snapshot. The standbyReports API bypasses shared
// reports() cache state and coalesces concurrent upstream reads without mutating it.
export async function readFreshUsage(ctx: any, signal?: AbortSignal, readReports: (ctx: any, provider: string) => Promise<any[]> = defaultReports, now = Date.now()): Promise<StandbyUsage | undefined> {
  try {
    const privateReader = ctx?.codexStandby?.reports
    const usageReader = ctx?.modelRegistry?.authStorage?.usage?.standbyReports
    const reports = typeof privateReader === "function"
      ? await privateReader(signal)
      : typeof usageReader === "function"
        ? await usageReader.call(ctx.modelRegistry.authStorage.usage, signal)
        : await readReports(ctx, CODEX)
    const eligible: { left: number; reset?: number; fetched: number }[] = []
    for (const report of reports) {
      const fetched = number(report?.fetchedAt)
      if (fetched === undefined || now - fetched > 30 * 60_000 || fetched > now + 60_000) continue
      const rows = Array.isArray(report?.limits) ? report.limits : []
      let five: { left: number; reset?: number } | undefined
      for (const row of rows) {
        if (row?.scope?.tier !== undefined || row?.scope?.modelId !== undefined) continue
        const id = windowId(row)
        const value = left(row)
        if (id !== "5h" || value === undefined) continue
        const reset = number(row?.window?.resetsAt)
        if (reset !== undefined && reset <= now) continue
        if (!five || value > five.left) five = { left: value, reset }
      }
      const metadata = report?.metadata
      const state = String(report?.state ?? report?.status ?? "").toLowerCase()
      const unavailable = metadata?.allowed === false || metadata?.limitReached === true ||
        ["blocked", "unavailable", "depleted", "error"].some((s) => state.includes(s))
      if (five && !unavailable) eligible.push({ ...five, fetched })
    }
    if (!eligible.length) return undefined
    // Unknown account routing is fail-safe: every eligible account must clear the threshold, so use the lowest quota.
    const best = eligible.reduce((best, row) => row.left < best.left ? row : best)
    return { remaining: best.left, resetsAt: best.reset, fetchedAt: best.fetched }
  } catch { return undefined }
}

export const reportReader = (ctx: any, readReports?: (ctx: any, provider: string) => Promise<any[]>, clock: () => number = Date.now) => (signal?: AbortSignal) => readFreshUsage(ctx, signal, readReports, clock())
