// The Claude hook scripts that are not tool gates, on omp's lifecycle events. They are advisory: a
// missing script, a crash, a timeout or an error in this file must never trap the session, so every
// failure ends in one visible warning and the turn or prompt goes on (runChain runs them with
// `advisory`). Only a script's own verdict counts, and only where omp has a way to act on it.
//
//   Claude hook                           omp event                       what a script's block does
//   Stop                                  session_stop (main session)     one continuation turn, all reasons joined
//   UserPromptSubmit                      before_agent_start (main)       nothing to block; context becomes one hidden message
//   SessionStart                          the first before_agent_start,   same message; again after session_clear
//                                         and the first after a clear
//   SubagentStart                         a subagent's first before_agent_start
//   SubagentStop / SubagentHandback       tool_call of the subagent's `yield`   the yield is refused, the subagent can fix its report
//                                         turn_end of a subagent with a plain   a hidden follow-up turn carries the reason
//                                         final message (no `yield`)
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { scriptsFor, type GateKind } from "./manifest.ts"
import { buildEventPayload, type BridgeAgent } from "./payload.ts"
import { LENGTH_COMPLAINT, NO_LIMIT, ompLimitText, saveAndShorten, singleString } from "./report-overflow.ts"
import { defaultClaudeDir, type BridgeResult, type ChainOptions, type ChainStep } from "./run.ts"

// Below omp's 30 s limit on an extension handler, one deadline per event.
export const EVENT_DEADLINE_MS = 25_000
export const CONTEXT_TYPE = "claude-hook-context"

// Send-backs the bridge allows a subagent for a plain final message. The script caps itself at two; this is the
// bridge's own bound, so a script that always blocks (or a stale state file) can never keep a subagent looping.
export const FINAL_MESSAGE_SEND_BACKS = 2
export const HANDBACK_TYPE = "claude-hook-handback"

export type LifecycleDeps = {
  off: boolean
  runEvent: (o: ChainOptions) => Promise<BridgeResult>
  scriptEnv?: Record<string, string | undefined>
  claudeDir?: string
}

// With a UI the message is a notification. Without one (print or RPC mode) a warning goes to stderr, which
// leaves the stdout of print and JSON output alone; a subagent never writes there, because it runs inside its
// parent's terminal UI with hasUI false (task/executor.ts).
export function tell(ctx: any, message: string, level: string) {
  try {
    if (ctx?.hasUI && ctx.ui?.notify) ctx.ui.notify(message, level)
    else if (ctx?.hasUI === false && level === "warning" && ctx?.agent?.kind !== "sub") process.stderr.write(`${message}\n`)
  } catch {}
}

// The start text of context-docs-start ends with a "Tool card" written for Claude Code (Bash, Read, Edit with
// capitals, Monitor, ToolSearch, sleep limits). omp's tools are lower case and differ, so it is cut off.
const stripToolCard = (text: string) => text.replace(/\n*Tool card:\n[\s\S]*$/, "").trim()

// A start script that keeps failing is given up on after this many prompts, so a broken script is not re-run forever.
export const START_ATTEMPTS = 3

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)

// The text of a message's text parts, joined; thinking and tool calls are left out.
export function messageText(content: unknown): string | undefined {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return undefined
  return content
    .filter((p) => isRecord(p) && p.type === "text" && typeof p.text === "string")
    .map((p) => (p as { text: string }).text)
    .join("\n")
}

// A yield's `data` is free-form (a string, or an object whose fields hold the report), so the report is the
// string values in order.
export function reportText(data: unknown, depth = 0): string {
  if (typeof data === "string") {
    // omp 19.6.0 with Anthropic sends `data` as a JSON-encoded string of the object. Read as it stands, its newlines
    // are escapes on one line and the script's line-anchored checks find no section, so a good report is sent back.
    // Only text that parses to an object or array is unwrapped; anything else is the report as written.
    const t = data.trim()
    if (depth <= 4 && (t.startsWith("{") || t.startsWith("["))) {
      try {
        const parsed = JSON.parse(t)
        if (parsed !== null && typeof parsed === "object") return reportText(parsed, depth + 1)
      } catch {}
    }
    return data
  }
  if (depth > 4) return ""
  const parts = Array.isArray(data) ? data : isRecord(data) ? Object.values(data) : []
  return parts.map((v) => reportText(v, depth + 1)).filter((t) => t.trim() !== "").join("\n")
}

export function makeLifecycle(deps: LifecycleDeps) {
  // Sessions whose start context was given, and those cleared since (a clear starts them again).
  const started = new Set<string>()
  const cleared = new Set<string>()
  const startFailures = new Map<string, number>()
  // The text of the Stop continuation the bridge asked for, per session, until omp hands it back as a prompt.
  const ownContinuation = new Map<string, string>()
  // Send-backs of a subagent's plain final message, per `<session>-<agent id>`.
  const finalSendBacks = new Map<string, number>()

  // The session manager's id is the one every event shares. session_stop's own session_id can be a provider
  // session id, and the reply-cap approval written on the prompt is read at the end of the turn by id.
  const sessionId = (ctx: any, fallback?: unknown) => String(ctx?.sessionManager?.getSessionId?.() ?? fallback ?? "omp-session")
  const agentOf = (ctx: any): BridgeAgent | undefined => ctx?.agent
  const stepsOf = (kind: GateKind, payload: Record<string, unknown>): ChainStep[] => scriptsFor(kind).map((script) => ({ script, payloads: [payload] }))
  const run = (ctx: any, steps: ChainStep[], extra: Partial<ChainOptions> = {}) =>
    deps.runEvent({ steps, cwd: ctx?.cwd, env: deps.scriptEnv, claudeDir: deps.claudeDir, noun: "hook", advisory: true, deadlineMs: EVENT_DEADLINE_MS, ...extra })
  const report = (ctx: any, r: BridgeResult) => {
    for (const w of r.warnings) tell(ctx, `claude-hook-bridge warning: ${w}`, "warning")
    for (const n of r.notices) tell(ctx, n, "info")
  }
  const failed = (ctx: any, what: string, error: unknown) =>
    tell(ctx, `claude-hook-bridge warning: ${what} failed inside the bridge (${error instanceof Error ? error.message : String(error)}); continuing without it`, "warning")

  async function onStop(event: any, ctx: any) {
    if (deps.off) return undefined
    try {
      // omp emits session_stop for the main session only; the reply cap and the completion line are
      // person-facing rules, so a subagent is skipped here too.
      if (agentOf(ctx)?.kind === "sub") return undefined
      const last = event?.last_assistant_message
      // An aborted or errored turn has nothing to answer for. omp itself skips an abort and a session that waits on
      // background work, and does not emit this event then.
      if (!isRecord(last) || (last.role !== undefined && last.role !== "assistant")) return undefined
      if (last.stopReason !== undefined && last.stopReason !== "stop") return undefined
      const text = messageText(last.content)
      if (text === undefined) return undefined
      const active = event?.stop_hook_active === true
      // No transcript_path: omp's session file is not in Claude's transcript format, and the scripts read the
      // reply from last_assistant_message first.
      const payload = buildEventPayload({ event: "Stop", sessionId: sessionId(ctx, event?.session_id), extra: { stop_hook_active: active, last_assistant_message: text } })
      const r = await run(ctx, stepsOf("stop", payload), { joinBlocks: true })
      report(ctx, r)
      if (!r.block) return undefined
      // omp is already continuing because of a stop hook: the scripts allow that second stop themselves, so a
      // block now means a script is looping. Ending the turn is the only safe answer.
      if (active) {
        tell(ctx, "claude-hook-bridge warning: a Stop script blocked again although stop_hook_active was set; ignored so the session cannot loop", "warning")
        return undefined
      }
      // `continue`, not `decision: "block"`: omp counts these continuations against its own cap, a block does not.
      if (r.reason) ownContinuation.set(sessionId(ctx, event?.session_id), r.reason)
      return { continue: true, additionalContext: r.reason }
    } catch (error) {
      failed(ctx, "the end-of-turn check", error)
      return undefined
    }
  }

  async function onBeforeAgentStart(event: any, ctx: any) {
    if (deps.off || event?.reason !== "prompt") return undefined
    try {
      const agent = agentOf(ctx)
      const sub = agent?.kind === "sub"
      const sid = sessionId(ctx)
      const t0 = Date.now()
      const parts: string[] = []
      // omp feeds the bridge's own Stop continuation back as a prompt. In Claude a Stop continuation is not a
      // UserPromptSubmit, so the prompt scripts skip it (the reminder would repeat and the completion-gate baseline of
      // the turn would be rewritten). Only the exact text the Stop handler returned counts, once: a person's typed
      // text that merely resembles it is a prompt, and any other prompt drops the marker.
      const own = ownContinuation.get(sid)
      ownContinuation.delete(sid)
      const prompt = typeof event?.prompt === "string" ? event.prompt : ""
      const isOwnContinuation = !sub && own !== undefined && prompt.trim() === own.trim()
      // Start context: marked as given only when its scripts ran without a warning, so a failure is retried on the
      // next prompt (up to START_ATTEMPTS times) instead of losing the context for the whole session.
      if (!started.has(sid)) {
        const payload = sub
          ? buildEventPayload({ event: "SubagentStart", sessionId: sid, agent })
          : buildEventPayload({ event: "SessionStart", sessionId: sid, extra: { source: cleared.has(sid) ? "clear" : "startup" } })
        const r = await run(ctx, stepsOf(sub ? "subagent-start" : "session-start", payload), { plainContext: true, deadlineMs: EVENT_DEADLINE_MS / 2 })
        report(ctx, r)
        if (r.warnings.length === 0) started.add(sid)
        else {
          const failures = (startFailures.get(sid) ?? 0) + 1
          startFailures.set(sid, failures)
          if (failures >= START_ATTEMPTS) started.add(sid)
        }
        const text = sub && r.additionalContext ? ompLimitText(stripToolCard(r.additionalContext)) : r.additionalContext
        if (text) parts.push(text)
      }
      // UserPromptSubmit is the person's prompt; a subagent's task text is not one.
      if (!sub && !isOwnContinuation) {
        const payload = buildEventPayload({ event: "UserPromptSubmit", sessionId: sid, extra: { prompt } })
        const r = await run(ctx, stepsOf("prompt", payload), { plainContext: true, deadlineMs: Math.max(1, EVENT_DEADLINE_MS - (Date.now() - t0)) })
        report(ctx, r)
        if (r.additionalContext) parts.push(r.additionalContext)
      }
      // One message: omp keeps one per handler and a hidden, agent-attributed one is not shown as the person's words.
      if (parts.length === 0) return undefined
      return { message: { customType: CONTEXT_TYPE, content: parts.join("\n\n"), display: false, attribution: "agent" } }
    } catch (error) {
      failed(ctx, "the prompt hooks", error)
      return undefined
    }
  }

  function onClear(_event: any, ctx: any) {
    const sid = sessionId(ctx)
    started.delete(sid)
    startFailures.delete(sid)
    cleared.add(sid)
  }


  const handbackPayload = (ctx: any, text: string, extra: Record<string, unknown> = {}) => {
    const agent = agentOf(ctx)
    const sid = sessionId(ctx)
    return buildEventPayload({ event: "PreToolUse", sessionId: sid, agent: { ...agent, id: `${sid}-${agent?.id ?? "agent"}` }, extra: { tool_name: "SubagentHandback", tool_input: { message: text }, ...extra } })
  }

  // Ask the script without touching its send-back count: its state goes to a folder that is thrown away.
  async function probeReport(ctx: any, text: string, env?: Record<string, string>): Promise<BridgeResult> {
    const state = mkdtempSync(join(tmpdir(), "handback-probe-"))
    try {
      return await run(ctx, stepsOf("handback", handbackPayload(ctx, text, { scratchpad_dir: state })), env ? { env: { ...(deps.scriptEnv ?? process.env), ...env } } : {})
    } finally {
      rmSync(state, { recursive: true, force: true })
    }
  }

  // The short copy of a report whose only fault is its length, with the full text saved; otherwise undefined.
  // A failure here must not skip the real check, so it only means "no short copy".
  async function shortCopy(ctx: any, text: string): Promise<string | undefined> {
    try {
      return await makeShortCopy(ctx, text)
    } catch (error) {
      failed(ctx, "shortening the report", error)
      return undefined
    }
  }

  async function makeShortCopy(ctx: any, text: string): Promise<string | undefined> {
    const first = await probeReport(ctx, text)
    const limit = LENGTH_COMPLAINT.exec(first.reason ?? "")?.[1]
    if (!first.block || !limit) return undefined
    const evidence = await probeReport(ctx, text, { CLAUDE_HANDBACK_MAX_CHARS: NO_LIMIT })
    if (evidence.block || evidence.warnings.length > 0) return undefined
    const env = deps.scriptEnv ?? process.env
    const hooksDir = join(resolve(deps.claudeDir ?? defaultClaudeDir(env)), "local-hooks")
    return saveAndShorten({ text, limit: Number(limit), hooksDir, env, sessionId: sessionId(ctx), agentId: String(agentOf(ctx)?.id ?? "agent") })
  }

  // Ask the hand-back script about a subagent's report. Returns the refusal reason, or undefined when it passes (or
  // anything fails: advisory, so the warning is shown and the report goes through). A report that is long and also
  // fails another check is told about that check only: once it passes, its length no longer sends it back.
  async function judgeReport(ctx: any, text: string, canShorten: boolean): Promise<string | undefined> {
    const r = await run(ctx, stepsOf("handback", handbackPayload(ctx, text)))
    report(ctx, r)
    if (!r.block) return undefined
    const reason = r.reason ?? "[claude-hook-bridge] the hand-back check refused this report"
    if (!canShorten || !LENGTH_COMPLAINT.test(reason)) return reason
    try {
      const evidence = await probeReport(ctx, text, { CLAUDE_HANDBACK_MAX_CHARS: NO_LIMIT })
      return evidence.block ? reason.replace(LENGTH_COMPLAINT, "") : reason
    } catch (error) {
      failed(ctx, "shortening the report", error)
      return reason
    }
  }

  // A subagent's final report is its `yield` when the task has an output schema: refusing the call sends the
  // subagent back to fix the report, which is what Claude's SubagentHandback check does. Only a terminal yield with
  // report text is judged. (Without a schema omp gives the subagent no `yield`; onTurnEnd covers that case.)
  async function onYield(event: any, ctx: any): Promise<{ block: true; reason: string } | { input: Record<string, unknown> } | undefined> {
    if (deps.off || agentOf(ctx)?.kind !== "sub") return undefined
    try {
      const input = event?.input
      if (!isRecord(input)) return undefined
      if (typeof input.error === "string" && input.error.trim()) return undefined
      if (input.type !== undefined && input.type !== null && typeof input.type !== "string") return undefined
      const text = reportText(input.data)
      if (!text.trim()) return undefined
      const only = singleString(input.data)
      const short = only ? await shortCopy(ctx, text) : undefined
      // The short copy is judged for real, which records the pass as it would for any accepted report.
      const reason = await judgeReport(ctx, short ?? text, !!only)
      if (reason) return { block: true, reason }
      return short !== undefined && only ? { input: { ...input, data: only.replace(short) } } : undefined
    } catch (error) {
      failed(ctx, "the hand-back check", error)
      return undefined
    }
  }

  // omp's default (task.structured off) gives a subagent no `yield`: it ends with a plain final assistant message
  // that goes straight to the parent. The last point where the subagent can still be sent back is its `turn_end`: a
  // hidden follow-up message with triggerTurn starts another turn in the same session. Only a finished turn is
  // judged (stopReason "stop", text, no tool call), the script's own two-send-back limit and the bridge's cap bound
  // it, and every failure lets the report through.
  async function onTurnEnd(event: any, ctx: any, send?: (content: string) => void) {
    if (deps.off || agentOf(ctx)?.kind !== "sub" || !send) return undefined
    try {
      if (Array.isArray(event?.toolResults) && event.toolResults.length > 0) return undefined
      const text = finalText(event?.message)
      if (!text) return undefined
      const key = `${sessionId(ctx)}-${agentOf(ctx)?.id ?? "agent"}`
      const used = finalSendBacks.get(key) ?? 0
      if (used >= FINAL_MESSAGE_SEND_BACKS) return undefined
      const reason = await judgeReport(ctx, text, true)
      if (!reason) return undefined
      finalSendBacks.set(key, used + 1)
      send(reason)
    } catch (error) {
      failed(ctx, "the hand-back check", error)
    }
    return undefined
  }

  // The text of a message that ends a subagent's turn: finished, with text and no tool call.
  function finalText(message: unknown): string | undefined {
    if (!isRecord(message) || message.role !== "assistant" || message.stopReason !== "stop") return undefined
    if (Array.isArray(message.content) && message.content.some((p) => isRecord(p) && p.type === "toolCall")) return undefined
    const text = messageText(message.content)
    return text?.trim() ? text : undefined
  }

  // omp lets `assistant_message` replace the text of a finished message before it is kept; `turn_end`, which sends a
  // report back, runs after it and judges what is left. Only the text blocks change.
  async function onAssistantMessage(event: any, ctx: any) {
    if (deps.off || agentOf(ctx)?.kind !== "sub") return undefined
    try {
      const message = event?.message
      const text = finalText(message)
      if (!text || !Array.isArray(message.content)) return undefined
      const short = await shortCopy(ctx, text)
      if (short === undefined) return undefined
      let placed = false
      return {
        content: message.content.map((p: any) => {
          if (p?.type !== "text") return p
          const next = { ...p, text: placed ? "" : short }
          placed = true
          return next
        }),
      }
    } catch (error) {
      failed(ctx, "the hand-back check", error)
      return undefined
    }
  }

  return { onStop, onBeforeAgentStart, onClear, onYield, onTurnEnd, onAssistantMessage }
}
