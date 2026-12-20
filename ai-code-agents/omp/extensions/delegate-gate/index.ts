// omp wiring for the delegate gate. Two jobs, both for the main agent only:
// 1. at session_start and again at each turn_start, set the active tool list: the allow-list
//    while the gate is on, the original tools while an off switch is active (so touching or
//    removing the off file takes effect at the next turn);
// 2. a tool_call backstop that blocks anything outside the allow-list.
// Subagents keep their tools; the factory is rebound into every subagent session by omp.
import { decideGate, gateState, MAIN_TOOLS } from "./decide.ts"
import { statSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join } from "node:path"
import { OFF_FILE, offFilePath, readOffFile } from "./off-switch.ts"

export type GateDeps = { env?: Record<string, string | undefined>; offFile?: string }

type Pi = {
  on: (event: string, handler: (event: any, ctx: any) => unknown) => void
  getActiveTools?: () => unknown
  getAllTools?: () => unknown
  setActiveTools?: (names: string[]) => unknown
}

const nameOf = (t: unknown) => (typeof t === "string" ? t : (t as { name?: string } | undefined)?.name)
const namesOf = (list: unknown) => (Array.isArray(list) ? (list.map(nameOf).filter(Boolean) as string[]) : [])

// Is this read target a directory? Tries the path as written and without a trailing `:50-100` style selector.
// Relative paths resolve against the session's folder (ctx.cwd) when omp gives one, else the process folder; `~`
// against the home folder. A stat error counts as not a directory.
function isDirectoryIn(cwd: string | undefined, path: string): boolean {
  const full = (p: string) => (p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : isAbsolute(p) ? p : join(cwd || process.cwd(), p))
  const isDir = (p: string) => {
    try {
      return statSync(full(p)).isDirectory()
    } catch {
      return false
    }
  }
  return isDir(path) || (/:[^/]*$/.test(path) && isDir(path.replace(/:[^/]*$/, "")))
}

// Factory so tests can inject the environment and the off-file path.
export function makeExtension(deps: GateDeps = {}) {
  return (pi: Pi) => {
    const env = () => deps.env ?? process.env
    const state = () => gateState({ env: env(), offFile: readOffFile(deps.offFile ?? offFilePath(OFF_FILE, env())), now: Date.now() })
    let original: string[] | undefined

    // Never throws: a failure here leaves the tool_call backstop in charge.
    const sync = async (ctx: { agent?: { kind?: string } } | undefined) => {
      if (ctx?.agent?.kind === "sub") return
      try {
        original ??= namesOf(pi.getActiveTools?.())
        const available = new Set(namesOf(pi.getAllTools?.()))
        const wanted = state().restricted ? MAIN_TOOLS : original
        await pi.setActiveTools?.(available.size ? wanted.filter((n) => available.has(n)) : wanted)
      } catch {}
    }
    pi.on("session_start", async (_event, ctx) => void (await sync(ctx)))
    pi.on("turn_start", async (_event, ctx) => void (await sync(ctx)))

    pi.on("tool_call", async (event: { toolName: string; input: unknown }, ctx: { agent?: { kind?: string }; cwd?: string } | undefined) => {
      const kind = ctx?.agent?.kind
      try {
        const decision = decideGate({
          tool: event.toolName,
          input: event.input,
          agentKind: kind,
          offFile: readOffFile(deps.offFile ?? offFilePath(OFF_FILE, env())),
          env: env(),
          now: Date.now(),
          isDirectory: (path: string) => isDirectoryIn(ctx?.cwd, path),
        })
        return decision.block ? { block: true, reason: `[delegate-gate] ${decision.reason}` } : undefined
      } catch (error) {
        // Fail closed for the main agent; a subagent is never blocked by an internal error.
        if (kind === "sub") return undefined
        return { block: true, reason: `[delegate-gate] the gate failed to evaluate this call (${error instanceof Error ? error.message : String(error)}); delegate it to a subagent through the task tool.` }
      }
    })
  }
}

export default makeExtension()
