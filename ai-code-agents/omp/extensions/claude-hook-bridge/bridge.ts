// Factory for the Claude hook bridge: on every gated tool_call, run the bridged Claude hook scripts
// registered for that tool (see manifest.ts) and honour the first block. bash runs the git-safety
// chain; write, edit and ast_edit, read, task and the SQL and mail MCP tools run their own gates
// (plan.ts maps their arguments); eval, debug, ssh and the write operations of github and gitlab are
// refused outright, as no hook can judge them. A tool no gate covers passes with no script run.
// The scripts keep their own ~/.claude config and off-files, so one switch serves both tools.
//
// The lifecycle scripts (end of turn, prompt, session start, subagent start and hand-back)
// are advisory and live in events.ts: their failures only warn, they never trap the session.
//
// A script's own failure (crash, odd exit, garbage, timeout) allows the call with a warning, as Claude
// Code does. A failure in the bridge's own code blocks the call: shell work happens in subagents, so
// failing open would silently switch every git gate off. Recovery switch the agent cannot reach:
// start omp with OMP_HOOK_BRIDGE=off in its environment (read once, at load).
import { isMainThread } from "node:worker_threads"
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries"
import { gateState } from "../delegate-gate/decide.ts"
import { OFF_FILE, offFilePath, readOffFile } from "../delegate-gate/off-switch.ts"
import { agentShellMarker, approvalPhrase, makeApprovalStore } from "./approvals.ts"
import { HANDBACK_TYPE, makeLifecycle, tell } from "./events.ts"
import { explicitTaskAgentProblem, gatedKinds, planShellPatch, planToolCall } from "./plan.ts"
import type { TaskRouting } from "./task-routing.ts"
import { scriptsFor } from "./manifest.ts"
import { runBridge, runChain, type BridgeOptions, type BridgeResult, type ChainOptions } from "./run.ts"

type Pi = { on: (event: string, handler: (event: any, ctx: any) => unknown) => void; sendMessage?: (message: Record<string, unknown>, options?: Record<string, unknown>) => unknown }

export const OFF_ENV = "OMP_HOOK_BRIDGE"
const OFF_NOTICE = `[claude-hook-bridge] switched off by ${OFF_ENV}=off in omp's environment: bash commands and the gated file, read, task and MCP calls are NOT being checked by the Claude hooks.`
// Shared contract with per-repo omp gate installs: they defer to the global bridge when this marker is present.
const GATE_OWNER = Symbol.for("dfwsc.omp.gate-owner")

export type BridgeDeps = {
  run?: (o: BridgeOptions) => ReturnType<typeof runBridge>
  runTool?: (o: ChainOptions) => ReturnType<typeof runChain>
  // The lifecycle events' runner (tests: a spy around runChain).
  runEvent?: (o: ChainOptions) => ReturnType<typeof runChain>
  // Environment for the off switch (default: omp's own).
  env?: Record<string, string | undefined>
  // Environment and claude folder for the scripts themselves (tests: a temp HOME).
  scriptEnv?: Record<string, string | undefined>
  claudeDir?: string
  // Injected by the OMP entrypoint; Node tests supply a routing snapshot.
  taskRouting?: (cwd: string, modelMentionEntries?: () => readonly SessionEntry[]) => TaskRouting | Promise<TaskRouting>
  // Is omp's composer.predictions setting on? Injected like taskRouting; unknown means on.
  predictions?: (cwd: string) => boolean | Promise<boolean>
  // Is this copy of the extension on omp's main thread? (default: node:worker_threads; tests set it)
  mainThread?: boolean
}

export function makeExtension(deps: BridgeDeps = {}) {
  const run = deps.run ?? runBridge
  const runTool = deps.runTool ?? runChain
  const off = (deps.env ?? process.env)[OFF_ENV] === "off"
  if (!off) Reflect.set(globalThis, GATE_OWNER, { owner: "global-bridge", version: 1 })
  // delegate-gate.sh judges the main agent only: it takes a payload without agent_id for the main session, so a
  // subagent's call (which keeps its tools) skips it, and so does any call while omp's own delegate gate is off.
  const bashScripts = (kind: string | undefined) => {
    const env = deps.env ?? process.env
    const restricted = gateState({ env, offFile: readOffFile(offFilePath(OFF_FILE, env)), now: Date.now() }).restricted
    return scriptsFor("bash").filter((s) => s.file !== "delegate-gate.sh" || (kind !== "sub" && restricted))
  }
  // Outside the factory on purpose: omp calls it again for every subagent, and they must see the main session's approvals.
  // Only on the same thread: from 9 subagents at once omp starts more on worker threads, which load their own copy.
  const approvals = makeApprovalStore()
  // Why a typed approval cannot be recorded here, or undefined. `person` goes into the notice only they see;
  // `agent` into a denial the model reads, so it never says how to get past the agent-shell check.
  const approvalRefusal = async (cwd: string): Promise<{ person: string; agent: string } | undefined> => {
    const marker = agentShellMarker(deps.env ?? process.env)
    if (marker) return {
      person: `merge approvals are not recorded: this omp was started with ${marker} set, as from an agent's shell; it may be inherited from the terminal or a tmux or herdr server. Start omp from a fresh terminal, or run \`env -u CLAUDECODE -u OMPCODE omp\`.`,
      agent: "this session cannot record merge approvals; the user has to act.",
    }
    let on = true
    try {
      on = (await deps.predictions?.(cwd)) !== false
    } catch {}
    const predictions = "merge approvals are not recorded while composer predictions are on (ghost text could offer the phrase). Set composer.predictions to false in /settings, then type the phrase again."
    return on ? { person: predictions, agent: predictions } : undefined
  }
  const lifecycle = makeLifecycle({ off, runEvent: deps.runEvent ?? runChain, scriptEnv: deps.scriptEnv, claudeDir: deps.claudeDir })
  return (pi: Pi) => {
    let noticeGiven = false
    const rawTaskProblems = new Map<string, string>()
    if (!off) pi.on("assistant_message", (event: any, ctx: any) => {
      // A finalized model message still has the caller's arguments. The corresponding
      // tool_call may have an agent injected by OMP's schema. Store only failures,
      // up to one message's worth, so an unexecuted call doesn't retain its brief.
      rawTaskProblems.clear()
      for (const block of event.message.content) {
        if (block.type !== "toolCall" || block.name !== "task") continue
        const problem = explicitTaskAgentProblem(block.arguments)
        if (problem) rawTaskProblems.set(block.id, problem)
      }
      if (ctx?.agent?.kind === "sub") return lifecycle.onAssistantMessage(event, ctx)
    })
    // A merge approval: the whole message, typed by the person in the main session's editor. Never alters the input.
    if (!off) pi.on("input", async (event: any, ctx: any) => {
      try {
        const at = Date.now()
        const text = approvalPhrase(event?.text)
        if (!text || ctx?.agent?.kind !== "main") return
        approvals.drop(text)
        if (event.source !== "interactive" || ctx.mode !== "tui" || !ctx.hasUI || event.images?.length) return
        const refusal = await approvalRefusal(ctx.cwd)
        if (refusal) return tell(ctx, `claude-hook-bridge: ${refusal.person}`, "warning")
        approvals.add(text, at, ctx.sessionManager)
      } catch (error) {
        tell(ctx, `claude-hook-bridge warning: the merge approval was not recorded (${error instanceof Error ? error.message : String(error)})`, "warning")
      }
    })
    // The tool_call handler is registered last on purpose: tests (and any host that keeps only one handler) look it up as the last one.
    pi.on("session_stop", lifecycle.onStop)
    pi.on("before_agent_start", lifecycle.onBeforeAgentStart)
    pi.on("session_clear", lifecycle.onClear)
    // A subagent's plain final message is sent back through a hidden follow-up turn (omp gives it no `yield` by default).
    pi.on("turn_end", (event: any, ctx: any) =>
      lifecycle.onTurnEnd(event, ctx, typeof pi.sendMessage === "function" ? (content) => pi.sendMessage({ customType: HANDBACK_TYPE, content, display: false, attribution: "agent" }, { deliverAs: "followUp", triggerTurn: true }) : undefined),
    )
    pi.on("tool_call", async (event: { toolName: string; toolCallId?: string; input: unknown }, ctx) => {
      const toolName = event?.toolName
      if (toolName === "yield") return await lifecycle.onYield(event, ctx)
      if (gatedKinds(toolName).length === 0) return undefined
      if (off) {
        if (noticeGiven) return undefined
        noticeGiven = true
        tell(ctx, OFF_NOTICE, "warning")
        // Subagents have no UI, so the notice also goes to the model's context, once.
        return { additionalContext: OFF_NOTICE }
      }
      const isBash = toolName === "bash"
      const noun = isBash ? "command" : "tool call"
      try {
        // bash has no cwd argument (a leading `cd` is read by the scripts); the session cwd is the base.
        const cwd = ctx?.cwd
        if (typeof cwd !== "string" || !cwd) {
          return { block: true, reason: `[claude-hook-bridge] the session working directory is empty or not a string, so the git-safety hooks cannot judge this ${noun}. Fix the session directory and retry.` }
        }
        const sessionId = String(ctx?.sessionManager?.getSessionId?.() ?? "omp-session")
        let result: BridgeResult
        if (isBash) {
          const command = event.input && typeof event.input === "object" && "command" in event.input ? event.input.command : undefined
          if (typeof command !== "string" || !command.trim()) {
            return { block: true, reason: "[claude-hook-bridge] this bash call has no string `command` argument, so the git-safety hooks cannot check it. Retry with the command as a non-empty string." }
          }
          let hostApprovals: { text: string; at: number }[] = []
          try {
            hostApprovals = approvals.forCaller(ctx?.sessionManager, ctx?.agent?.kind)
          } catch {} // unreadable session: no approval, the gate denies the merge
          result = await run({ command, cwd, sessionId, agent: ctx?.agent, hostApprovals, scripts: bashScripts(ctx?.agent?.kind), ...(deps.scriptEnv ? { env: deps.scriptEnv } : {}), ...(deps.claudeDir ? { claudeDir: deps.claudeDir } : {}) })
          // `apply_patch` as a shell command edits files with no tool_call of its own: judge the patched paths too.
          const shellPatch = result.block ? undefined : planShellPatch(command, { cwd, home: (deps.scriptEnv ?? process.env).HOME, sessionId, agent: ctx?.agent })
          if (shellPatch?.kind === "block") return { block: true, reason: shellPatch.reason }
          if (shellPatch?.kind === "run") {
            const more = await runTool({ steps: shellPatch.steps, cwd, env: deps.scriptEnv, claudeDir: deps.claudeDir, noun: "tool call" })
            result = { ...more, warnings: [...result.warnings, ...more.warnings], notices: [...result.notices, ...more.notices], additionalContext: [result.additionalContext, more.additionalContext].filter(Boolean).join("\n") || undefined }
          }
        } else {
          const env = deps.scriptEnv ?? process.env
          let taskRouting: TaskRouting | undefined
          if (toolName === "task") {
            const problem = (event.toolCallId && rawTaskProblems.get(event.toolCallId)) || explicitTaskAgentProblem(event.input)
            if (event.toolCallId) rawTaskProblems.delete(event.toolCallId)
            if (problem) return { block: true, reason: `[claude-hook-bridge] Task call: ${problem}` }
            // Only m<N> names need the current session journal. File-based definitions
            // still win over tagged model agents, as in OMP's dispatch.
            const input = event.input as { agent?: string; tasks?: { agent: string }[] }
            const tagged = input.tasks ? input.tasks.some(({ agent }) => /^m\d+$/.test(agent.trim())) : /^m\d+$/.test(input.agent!.trim())
            taskRouting = await deps.taskRouting?.(cwd, tagged && ctx.sessionManager?.getBranch ? () => ctx.sessionManager.getBranch() : undefined)
          }
          const plan = planToolCall({ toolName, input: event.input, cwd, home: env.HOME, sessionId, agent: ctx?.agent, taskRouting })
          if (plan.kind === "skip") return undefined
          if (plan.kind === "block") return { block: true, reason: plan.reason }
          result = await runTool({ steps: plan.steps, cwd, env: deps.scriptEnv, claudeDir: deps.claudeDir, noun: "tool call" })
        }
        for (const w of result.warnings) tell(ctx, `claude-hook-bridge warning: ${w}`, "warning")
        for (const n of result.notices) tell(ctx, n, "info")
        if (result.block) {
          // Say why typing the phrase would not help here.
          if (!isBash || !result.reason?.includes("merge-gate (no-approval)")) return { block: true, reason: result.reason }
          // A worker's store is always empty, so "type the phrase" would be the wrong advice: say that first.
          if (ctx?.agent?.kind === "sub" && !(deps.mainThread ?? isMainThread)) return { block: true, reason: `[claude-hook-bridge] This subagent runs on a worker thread, which cannot see approvals typed in the main session. An approval already typed is still valid and typing it again will not help: run the merge from a subagent while fewer than 9 subagents are running. If none was typed yet, the person types it in the main session.\n${result.reason}` }
          const why = await approvalRefusal(ctx.cwd)
          return { block: true, reason: why ? `${result.reason} In omp ${why.agent}` : result.reason }
        }
        const lines = [...(result.additionalContext ? [result.additionalContext] : []), ...result.warnings.map((w) => `[claude-hook-bridge] warning: ${w}`)]
        return lines.length ? { additionalContext: lines.join("\n") } : undefined
      } catch (error) {
        return {
          block: true,
          reason: `[claude-hook-bridge] the bridge failed (${error instanceof Error ? error.message : String(error)}), so this ${noun} was not checked and is blocked. The user can restart omp with ${OFF_ENV}=off to disable the bridge.`,
        }
      }
    })
  }
}
