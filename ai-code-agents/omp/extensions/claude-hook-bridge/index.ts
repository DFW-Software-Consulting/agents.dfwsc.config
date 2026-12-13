// omp wiring for the Claude hook bridge: on every bash tool_call, run the bridged Claude hook scripts
// (see manifest.ts) and honour the first block. Logic lives in payload.ts, result.ts and run.ts.
// The scripts keep their own ~/.claude config and off-files, so one switch serves both tools.
//
// A script's own failure (crash, odd exit, garbage, timeout) allows the call with a warning, as Claude
// Code does. A failure in the bridge's own code blocks the call: shell work happens in subagents, so
// failing open would silently switch every git gate off. Recovery switch the agent cannot reach:
// start omp with OMP_HOOK_BRIDGE=off in its environment (read once, at load).
import { runBridge, type BridgeOptions } from "./run.ts"

type Pi = { on: (event: string, handler: (event: any, ctx: any) => unknown) => void }

export const OFF_ENV = "OMP_HOOK_BRIDGE"
const OFF_NOTICE = `[claude-hook-bridge] switched off by ${OFF_ENV}=off in omp's environment: bash commands are NOT being checked by the Claude git-safety hooks.`

export function makeExtension(deps: { run?: (o: BridgeOptions) => ReturnType<typeof runBridge>; env?: Record<string, string | undefined> } = {}) {
  const run = deps.run ?? runBridge
  const off = (deps.env ?? process.env)[OFF_ENV] === "off"
  return (pi: Pi) => {
    let noticeGiven = false
    pi.on("tool_call", async (event: { toolName: string; input: any }, ctx: any) => {
      if (event?.toolName !== "bash") return undefined
      if (off) {
        if (noticeGiven) return undefined
        noticeGiven = true
        tell(ctx, OFF_NOTICE, "warning")
        // Subagents have no UI, so the notice also goes to the model's context, once.
        return { additionalContext: OFF_NOTICE }
      }
      // The bash tool's argument is a string `command` (omp://tools/bash.md). Anything else cannot be
      // judged, so it is refused rather than passed through unchecked.
      const command = event.input?.command
      if (typeof command !== "string" || !command.trim()) {
        return { block: true, reason: "[claude-hook-bridge] this bash call has no string `command` argument, so the git-safety hooks cannot check it. Retry with the command as a non-empty string." }
      }
      try {
        // bash has no cwd argument (a leading `cd` is read by the scripts); the session cwd is the base.
        const cwd = ctx?.cwd
        if (typeof cwd !== "string" || !cwd) {
          return { block: true, reason: "[claude-hook-bridge] the session working directory is empty or not a string, so the git-safety hooks cannot judge this command. Fix the session directory and retry." }
        }
        const sessionId = String(ctx?.sessionManager?.getSessionId?.() ?? "omp-session")
        const result = await run({ command, cwd, sessionId, agent: ctx?.agent })
        for (const w of result.warnings) tell(ctx, `claude-hook-bridge warning: ${w}`, "warning")
        for (const n of result.notices) tell(ctx, n, "info")
        if (result.block) return { block: true, reason: result.reason }
        const lines = [...(result.additionalContext ? [result.additionalContext] : []), ...result.warnings.map((w) => `[claude-hook-bridge] warning: ${w}`)]
        return lines.length ? { additionalContext: lines.join("\n") } : undefined
      } catch (error) {
        return {
          block: true,
          reason: `[claude-hook-bridge] the bridge failed (${error instanceof Error ? error.message : String(error)}), so this command was not checked and is blocked. The user can restart omp with ${OFF_ENV}=off to disable the bridge.`,
        }
      }
    })
  }
}

function tell(ctx: any, message: string, level: string) {
  try {
    if (ctx?.hasUI && ctx.ui?.notify) ctx.ui.notify(message, level)
  } catch {}
}

export default makeExtension()
