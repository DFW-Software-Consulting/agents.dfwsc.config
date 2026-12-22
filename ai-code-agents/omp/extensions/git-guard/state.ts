import { lstatSync, mkdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const GIT_GUARD_TTL_MS = 12 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000

export const defaultOffPath = (env: Record<string, string | undefined> = process.env): string =>
  env.CLAUDE_GIT_GUARD_OFF_FILE || join(env.HOME || homedir(), ".claude", "git-guard.off")

function regularFile(path: string): boolean {
  try { return statSync(path).isFile() } catch { return false }
}

export type GitGuardStatus = { off: boolean; until?: number; remainingMs: number }

// The Claude hook's contract is an mtime younger than 12 hours. The extension
// deliberately places the file 11 hours in the past, so that same contract
// expires exactly one hour after this command without a timer or hook change.
export function readStatus(path: string, now: number): GitGuardStatus {
  if (!regularFile(path)) return { off: false, remainingMs: 0 }
  try {
    const mtime = statSync(path).mtimeMs
    if (mtime > now) return { off: false, remainingMs: 0 }
    const until = mtime + GIT_GUARD_TTL_MS
    const remainingMs = Math.max(0, until - now)
    return remainingMs > 0 ? { off: true, until, remainingMs } : { off: false, remainingMs: 0 }
  } catch { return { off: false, remainingMs: 0 } }
}

export function turnOff(path: string, now: number): number {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  let committed = false
  try {
    writeFileSync(tmp, "", { mode: 0o600 })
    const mtime = Math.floor((now - 11 * HOUR) / 1000)
    utimesSync(tmp, mtime, mtime)
    renameSync(tmp, path)
    committed = true
    return mtime * 1000 + GIT_GUARD_TTL_MS
  } finally {
    if (!committed) try { unlinkSync(tmp) } catch {}
  }
}

export function turnOn(path: string): void {
  try {
    const st = lstatSync(path)
    if (st.isFile() || st.isSymbolicLink()) unlinkSync(path)
  } catch (e: unknown) {
    if (!(e instanceof Error) || !("code" in e) || e.code !== "ENOENT") throw e
  }
}

export function formatRemaining(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60000))
  if (ms > 0 && minutes === 0) return "1m remaining"
  if (minutes < 60) return `${minutes}m remaining`
  const hours = Math.floor(minutes / 60)
  const remainder = minutes % 60
  return remainder === 0 ? `${hours}h remaining` : `${hours}h ${remainder}m remaining`
}
