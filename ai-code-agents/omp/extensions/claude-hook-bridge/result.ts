// Turns one hook script's outcome into a decision, the way Claude Code reads a hook result. Pure.
export type RawResult = { stdout: string; stderr: string; exitCode: number | null; timedOut?: boolean; spawnError?: string; truncated?: boolean }
export type HookDecision = { block: boolean; reason?: string; additionalContext?: string; notice?: string; warning?: string }

const ASK_SUFFIX = " (omp cannot ask: the user must run or approve this command themselves.)"

// `advisory`: the hook is not a gate (end of turn, prompt, session start ...), so a script that could not
// start is a warning, not a block. `plainContext`: output that is not JSON is the context itself, as
// Claude Code reads the stdout of a prompt or session-start hook.
export type ParseOptions = { advisory?: boolean; plainContext?: boolean }

export function parseHookResult(raw: RawResult, opts: ParseOptions = {}): HookDecision {
  // The script never started: an environment or install fault, not a verdict, so the gate is not applied. Fail closed.
  if (raw.spawnError && opts.advisory) return { block: false, warning: `could not be started (${raw.spawnError}); skipped` }
  if (raw.spawnError) return { block: true, reason: `could not be started (${raw.spawnError}), so this command was not checked and is blocked. Repair the install, or the user can restart omp with OMP_HOOK_BRIDGE=off to disable the bridge.` }
  if (raw.truncated) return { block: false, warning: "output exceeded the byte cap (per stream); call allowed" }
  if (raw.timedOut) return { block: false, warning: "timed out; call allowed" }
  if (raw.exitCode === 2) {
    return { block: true, reason: raw.stderr.trim() || "blocked by the hook (exit 2) with no message" }
  }
  if (raw.exitCode !== 0) {
    const detail = raw.stderr.trim().slice(0, 200)
    return { block: false, warning: `exited ${raw.exitCode}${detail ? `: ${detail}` : ""}; call allowed` }
  }
  const text = raw.stdout.trim()
  if (!text) return { block: false }
  if (opts.plainContext && !text.startsWith("{")) return { block: false, additionalContext: text }
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    return { block: false, warning: `printed output that is not valid JSON (${text.slice(0, 80)}); call allowed` }
  }
  if (!json || typeof json !== "object") return { block: false, warning: "printed JSON that is not an object; call allowed" }
  const spec = json.hookSpecificOutput && typeof json.hookSpecificOutput === "object" ? json.hookSpecificOutput : {}
  const additionalContext = str(spec.additionalContext) ?? str(json.additionalContext)
  const notice = str(json.systemMessage)
  const verdict = spec.permissionDecision ?? (json.decision === "block" ? "deny" : undefined)
  const reason = str(spec.permissionDecisionReason) ?? str(json.reason) ?? "blocked by a hook with no reason given"
  if (verdict === "deny") return { block: true, reason }
  if (verdict === "ask") return { block: true, reason: reason + ASK_SUFFIX }
  return { block: false, additionalContext, notice }
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined
}
