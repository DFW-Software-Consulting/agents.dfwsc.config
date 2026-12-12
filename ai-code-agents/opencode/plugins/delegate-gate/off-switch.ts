// Shared 12-hour off-file helper for the delegate-gate and model-router plugins.
// An off switch is a regular file whose mtime is under 12 hours old; an older
// file is ignored (the caller's message says it expired) so a forgotten switch
// cannot disable a control for good.
import { statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const OFF_TTL_MS = 12 * 60 * 60 * 1000

export type OffFile = { exists: boolean; mtimeMs?: number }

// A file dated further ahead than this is not a real "touch", so it never counts (a future
// mtime would otherwise keep the switch on for good).
export const MAX_FUTURE_SKEW_MS = 60 * 1000

export function offSwitchState(file: OffFile | undefined, now: number): "none" | "active" | "expired" | "invalid" {
  if (!file?.exists || typeof file.mtimeMs !== "number") return "none"
  if (file.mtimeMs - now > MAX_FUTURE_SKEW_MS) return "invalid"
  return now - file.mtimeMs < OFF_TTL_MS ? "active" : "expired"
}

// Only a regular file counts. Anything unreadable counts as absent.
export function readOffFile(path: string): OffFile {
  try {
    const stat = statSync(path)
    return stat.isFile() ? { exists: true, mtimeMs: stat.mtimeMs } : { exists: false }
  } catch {
    return { exists: false }
  }
}

export function offFilePath(name: string, env: Record<string, string | undefined> = process.env, home = homedir()) {
  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode", name)
}
