import { StandbyController, formatStatus, type ControllerDeps } from "./controller.ts"
import { reportReader } from "./report.ts"

export type Deps = { now?: () => number; readReports?: (ctx: any, provider: string) => Promise<any[]>; pollMs?: number; maxPollMs?: number; sleep?: (ms: number) => Promise<void> }
type Pi = { on: (event: string, handler: (event: any, ctx: any) => unknown) => void; registerCommand?: (name: string, def: { description: string; handler: (args: string, ctx: any) => unknown }) => void }
const USAGE = "Usage: /codex-standby [on|off|status]"

export function makeExtension(deps: Deps = {}) {
  return (pi: Pi) => {
    let controller: StandbyController | undefined
    let boundCtx: any
    const bind = (ctx: any) => {
      if (controller) return controller
      boundCtx = ctx
      const read = reportReader(ctx, deps.readReports, deps.now)
      const options: ControllerDeps = { now: deps.now, read, pollMs: deps.pollMs, maxPollMs: deps.maxPollMs, sleep: deps.sleep }
      controller = new StandbyController(options)
      const bridge = ctx?.codexStandby
      if (bridge && typeof bridge.bind === "function") bridge.bind(controller)
      return controller
    }
    const tell = (ctx: any, text: string) => { if (typeof ctx?.ui?.notify === "function") ctx.ui.notify(text, "info"); else if (typeof ctx?.notify === "function") ctx.notify(text); else console.error(text) }
    pi.on("session_start", (_event, ctx) => { bind(ctx) })
    pi.on("session_shutdown", () => { controller?.shutdown() })
    pi.registerCommand?.("codex-standby", { description: "Hold Codex model attempts at 10% or less five-hour usage", handler: async (args, ctx) => {
      const target = bind(ctx)
      const value = String(args ?? "").trim().toLowerCase()
      if (value === "on") target.setEnabled(true)
      else if (value === "off") target.setEnabled(false)
      else if (value !== "" && value !== "status") { tell(ctx, USAGE); return }
      if (!ctx?.codexStandby?.bind) tell(ctx, "Codex Standby bridge is unavailable in this OMP runtime; status only, no model calls will be held.")
      tell(ctx, formatStatus(await target.refreshStatus()))
    } })
    void boundCtx
  }
}
export default makeExtension()
