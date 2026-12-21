// The ChatGPT/Codex guard switch: one small state file shared by every omp session, holding the time the
// guard comes back on. "Off" always has an end: the file stores an expiry, and anything at or past it, missing,
// unreadable or implausible (more than the configured duration ahead, e.g. the clock was changed) counts as ON.
// Nothing here runs timers; every reader asks `readGuard` with the current time. Written atomically.
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const DEFAULT_GUARD_OFF_HOURS = 5
const HOUR = 60 * 60 * 1000
const MAX_HOURS = 24 * 14

// Next to the sibling extensions' state (free-model-watch keeps ~/.local/state/omp-free-models). Never config.yml.
export const defaultGuardPath = (env: Record<string, string | undefined> = process.env): string =>
  env.OMP_CODEX_GUARD_STATE || join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "omp-codex-guard", "state.json")

// `codexUsageSwitch.guardOffHours` from config.yml: a number above 0 and at most 336. Anything else is 5 with a warning.
export function resolveGuardMs(raw: unknown): { ms: number; hours: number; warning?: string } {
  const v = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).guardOffHours : undefined
  if (v === undefined || v === null) return { ms: DEFAULT_GUARD_OFF_HOURS * HOUR, hours: DEFAULT_GUARD_OFF_HOURS }
  if (typeof v === "number" && Number.isFinite(v) && v > 0 && v <= MAX_HOURS) return { ms: v * HOUR, hours: v }
  return { ms: DEFAULT_GUARD_OFF_HOURS * HOUR, hours: DEFAULT_GUARD_OFF_HOURS, warning: `[codex-usage-switch] invalid guardOffHours in config.yml (a number above 0, at most ${MAX_HOURS}); using ${DEFAULT_GUARD_OFF_HOURS}.` }
}

const MAX_STATE_BYTES = 4096

// The text of a regular file of at most MAX_STATE_BYTES, or undefined. Opened non-blocking and checked with
// fstat on the open descriptor, so a FIFO, a device (a symlink to /dev/zero) or a directory at the path is
// never read and never waits for a writer.
function readRegularFile(path: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > MAX_STATE_BYTES) return undefined
    const buf = Buffer.alloc(st.size)
    let got = 0
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, got)
      if (n <= 0) break
      got += n
    }
    return buf.toString("utf8", 0, got)
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch {}
  }
}

// Set by the codex-guard extension on authStorage.health once it has wrapped health.model.
export const WRAP_MARK = Symbol.for("omp.codexGuard.wrapped")
export const reserveLifted = (ctx: any): boolean => !!ctx?.modelRegistry?.authStorage?.health?.[WRAP_MARK]

export type Guard = { off: boolean; until?: number; expired?: boolean }

// off: the guard is off right now (until = when it comes back). expired: the file held a valid-looking expiry that
// has now passed, which is how a session tells "ran out" from "never off" or "turned on by hand".
export function readGuard(path: string, now: number, durationMs: number): Guard {
  try {
    const text = readRegularFile(path)
    if (text === undefined) return { off: false }
    const raw = JSON.parse(text)
    const until = raw && typeof raw === "object" ? raw.offUntil : undefined
    if (typeof until !== "number" || !Number.isFinite(until)) return { off: false }
    if (until <= now) return { off: false, expired: true }
    if (until > now + durationMs) return { off: false }
    return { off: true, until }
  } catch {
    return { off: false }
  }
}

function writeAtomic(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, body, { mode: 0o600 })
  renameSync(tmp, path)
}

export const writeOff = (path: string, now: number, durationMs: number): number => {
  const until = now + durationMs
  writeAtomic(path, `${JSON.stringify({ offUntil: until })}\n`)
  return until
}

export const clearOff = (path: string): void => {
  if (existsSync(path)) writeAtomic(path, `${JSON.stringify({ offUntil: null })}\n`)
}

// Clock time in the machine's local zone, e.g. "9:40 PM" (spaces normalised: newer ICU puts a narrow no-break space before PM).
export const formatLocalTime = (ms: number): string => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).replace(/\s/g, " ")
