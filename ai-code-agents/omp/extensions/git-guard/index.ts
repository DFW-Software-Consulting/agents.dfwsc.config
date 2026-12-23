// Native omp command for the shared Claude git-guard bypass. The hook keeps its
// existing contract (a regular ~/.claude/git-guard.off file younger than 12h);
// off places that file 11h in the past, making the bypass last one hour.
import { defaultOffPath, formatRemaining, readStatus, turnOff, turnOn } from "./state.ts"

type Pi = {
  registerCommand?: (name: string, def: { description: string; handler: (args: string, ctx: unknown) => unknown }) => void
}

type Context = { ui?: { notify?: (message: string, level?: string) => void } }

const USAGE = "Usage: /git-guard [on|off|status]   (no argument shows the status)"

export type Deps = {
  env?: Record<string, string | undefined>
  now?: () => number
  offPath?: string
}

function say(ctx: unknown, message: string): void {
  const ui = (ctx && typeof ctx === "object" && "ui" in ctx) ? (ctx as Context).ui : undefined
  try {
    if (ui?.notify) ui.notify(message, "info")
    else process.stderr.write(`${message}\n`)
  } catch {}
}

export function makeExtension(deps: Deps = {}) {
  return (pi: Pi) => {
    const env = deps.env ?? process.env
    const now = deps.now ?? Date.now
    const path = deps.offPath ?? defaultOffPath(env)

    pi.registerCommand?.("git-guard", {
      description: "Turn the git-guard bypass on or off for one hour",
      handler: (args: string, ctx: unknown) => {
        try {
          const arg = String(args ?? "").trim().toLowerCase()
          if (arg === "" || arg === "status") {
            if (env.CLAUDE_GIT_GUARD === "off") return say(ctx, "git guard: off (CLAUDE_GIT_GUARD=off)")
            const status = readStatus(path, now())
            return say(ctx, status.off ? `git guard: off (${formatRemaining(status.remainingMs)})` : "git guard: on")
          }
          if (arg !== "on" && arg !== "off") return say(ctx, USAGE)
          if (arg === "on") {
            turnOn(path)
            if (env.CLAUDE_GIT_GUARD === "off") {
              return say(ctx, "git guard: still off (CLAUDE_GIT_GUARD=off). The off-file was removed, but the environment bypass remains active.")
            }
            return say(ctx, "git guard: on. The normal git protections apply from the next command.")
          }
          const until = turnOff(path, now())
          if (env.CLAUDE_GIT_GUARD === "off") {
            return say(ctx, "git guard: off (CLAUDE_GIT_GUARD=off). The environment bypass is permanent and does not expire; unset CLAUDE_GIT_GUARD to restore protections.")
          }
          say(ctx, `git guard: off (${formatRemaining(Math.max(0, until - now()))}). It comes back on by itself; /git-guard on ends it early.`)
        } catch (error: unknown) {
          const detail = error instanceof Error ? error.message : String(error)
          say(ctx, `git-guard: could not change the setting (${detail}).`)
        }
      },
    })
  }
}

export default makeExtension()
