// Runs the bridged scripts one by one with the payload on stdin. First block wins.
import { spawn } from "node:child_process"
import { accessSync, constants, existsSync, statSync, realpathSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { CLAUDE_DIR_ENV, scriptsFor, type BridgedScript } from "./manifest.ts"
import { buildPayload, type BridgeAgent } from "./payload.ts"
import { parseHookResult, type RawResult } from "./result.ts"

export const TIMEOUT_MS = 10_000
// One deadline for the whole chain. omp stops waiting on a tool_call handler after 30 s
// (extensionHandlers.toolCallTimeoutMs) and blocks, so the bridge ends first and cleanly.
export const DEADLINE_MS = 25_000
// The scripts exit 0 (allow) without these, so a missing one must block instead.
export const REQUIRED_TOOLS = ["bash", "jq", "python3"]

export type BridgeOptions = {
  command: string
  cwd: string
  sessionId: string
  agent?: BridgeAgent
  env?: Record<string, string | undefined>
  claudeDir?: string
  scripts?: BridgedScript[]
  timeoutMs?: number
  deadlineMs?: number
  maxOutputBytes?: number
}
export type BridgeResult = { block: boolean; reason?: string; additionalContext?: string; notices: string[]; warnings: string[] }

// One script and the payloads it judges (a call naming several files or tasks has one per item).
export type ChainStep = { script: BridgedScript; payloads: Record<string, unknown>[] }
// What runChain needs: the steps in order, the working directory, and the same knobs as BridgeOptions.
// `noun` names the thing being judged in block reasons ("command" for bash, "tool call" otherwise).
export type ChainOptions = {
  steps: ChainStep[]
  cwd: string
  env?: Record<string, string | undefined>
  claudeDir?: string
  timeoutMs?: number
  deadlineMs?: number
  maxOutputBytes?: number
  noun?: "command" | "tool call"
}

// Resolves the extension's own real path first, so a symlinked install (the extensions folder
// links into the repo) still finds ai-code-agents/claude.
export function defaultClaudeDir(env: Record<string, string | undefined> = process.env, moduleUrl: string = import.meta.url): string {
  if (env[CLAUDE_DIR_ENV]) return resolve(env[CLAUDE_DIR_ENV] as string)
  let self = fileURLToPath(moduleUrl)
  try {
    self = realpathSync(self)
  } catch {}
  return join(dirname(self), "../../../claude")
}

export const MAX_OUTPUT_BYTES = 1_000_000

export function runScript(interpreter: string, path: string, stdin: string, env: Record<string, string | undefined>, cwd: string, timeoutMs: number, maxBytes: number = MAX_OUTPUT_BYTES): Promise<RawResult> {
  return new Promise((resolve) => {
    let stdout = ""
    let stderr = ""
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    // detached: the script leads its own process group, so one signal reaches git, gh and friends too.
    const child = spawn(interpreter, [path], { cwd, env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"], detached: true })
    const killGroup = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL")
      } catch {
        try {
          child.kill("SIGKILL")
        } catch {}
      }
    }
    const done = (r: RawResult) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      resolve(r)
    }
    // The timeout settles the promise itself: a grandchild holding the pipes must not keep us waiting.
    timer = setTimeout(() => {
      killGroup()
      done({ stdout, stderr, exitCode: null, timedOut: true })
    }, timeoutMs)
    let outBytes = 0
    let errBytes = 0
    const collect = (which: "out" | "err") => (d: Buffer) => {
      if (settled) return
      if (which === "out") {
        stdout += d
        outBytes += d.length
      } else {
        stderr += d
        errBytes += d.length
      }
      if (outBytes > maxBytes || errBytes > maxBytes) {
        killGroup()
        done({ stdout: "", stderr: "", exitCode: 0, truncated: true })
      }
    }
    child.stdout.on("data", collect("out"))
    child.stderr.on("data", collect("err"))
    child.on("error", (e) => done({ stdout, stderr, exitCode: null, spawnError: e.message }))
    child.on("close", (code) => done({ stdout, stderr, exitCode: code }))
    child.stdin.on("error", () => {})
    child.stdin.end(stdin)
  })
}

// The bash tool: one payload, every script registered for bash (or the `scripts` override).
export async function runBridge(opts: BridgeOptions): Promise<BridgeResult> {
  const scripts = opts.scripts ?? scriptsFor("bash")
  const payload = buildPayload({ command: opts.command, cwd: typeof opts.cwd === "string" ? opts.cwd : "", sessionId: opts.sessionId, agent: opts.agent })
  return runChain({ ...opts, noun: "command", steps: scripts.map((script) => ({ script, payloads: [payload] })) })
}

// Runs the steps one by one, every payload of a step through its script. First block wins; one
// deadline covers the whole chain. This is the runner other events (end of turn, prompt, ...) reuse:
// build the payloads for the event, pick the scripts, call runChain.
export async function runChain(opts: ChainOptions): Promise<BridgeResult> {
  const env = opts.env ?? process.env
  const noun = opts.noun ?? "tool call"
  const plural = noun === "command" ? "bash commands" : "tool calls"
  // Resolved once, so the existence check and the spawn use the same absolute folder.
  const root = resolve(opts.claudeDir ?? defaultClaudeDir(env))
  const steps = opts.steps
  const out: BridgeResult = { block: false, notices: [], warnings: [] }
  // One directory for both the payload and the spawn. A missing one is refused, not replaced.
  if (typeof opts.cwd !== "string" || !opts.cwd) {
    out.block = true
    out.reason = `[claude-hook-bridge] the working directory is empty or not a string, so the git-safety hooks cannot judge this ${noun}. Fix the session directory and retry.`
    return out
  }
  const cwd = resolve(opts.cwd)
  if (!isDir(cwd)) {
    out.block = true
    out.reason = `[claude-hook-bridge] the working directory ${cwd} does not exist, so the git-safety hooks cannot judge this ${noun}. Fix the directory and retry.`
    return out
  }
  // No bridged script at all means a broken install: refuse rather than run every call unchecked.
  if (!steps.some((s) => existsSync(join(root, s.script.dir, s.script.file)))) {
    out.block = true
    out.reason = `[claude-hook-bridge] none of the Claude hook scripts were found under ${root}, so ${plural} cannot be checked. Repair the install or point ${CLAUDE_DIR_ENV} at the claude config folder (ai-code-agents/claude).`
    return out
  }
  // The scripts run with this env, so look on its PATH.
  const missing = REQUIRED_TOOLS.filter((t) => !onPath(t, env.PATH))
  if (missing.length) {
    out.block = true
    out.reason = `[claude-hook-bridge] ${missing.join(", ")} not found on PATH, and the hook scripts allow every call without it, so ${plural} cannot be checked. Install it or fix PATH. The user can restart omp with OMP_HOOK_BRIDGE=off to disable the bridge.`
    return out
  }
  const started = Date.now()
  const deadlineMs = opts.deadlineMs ?? DEADLINE_MS
  const deadlineReason = (file: string) => `[claude-hook-bridge] the overall ${deadlineMs} ms deadline for the hook scripts was reached at ${file}, so this ${noun} was not fully checked and is blocked. Retry; if it keeps happening a hook script is slow.`
  const contexts: string[] = []
  outer: for (const { script, payloads } of steps) {
    const path = join(root, script.dir, script.file)
    if (!existsSync(path)) {
      // A missing script means a broken install; allowing would silently switch that gate off.
      out.block = true
      out.reason = `[claude-hook-bridge] ${script.file}: the script was not found at ${path}, so this ${noun} was not checked and is blocked. Repair the install, or the user can restart omp with OMP_HOOK_BRIDGE=off to disable the bridge.`
      break
    }
    for (const p of payloads) {
      const remaining = deadlineMs - (Date.now() - started)
      if (remaining <= 0) {
        out.block = true
        out.reason = deadlineReason(script.file)
        break outer
      }
      const perScript = opts.timeoutMs ?? TIMEOUT_MS
      const raw = await runScript(script.interpreter, path, JSON.stringify({ ...p, cwd }), env, cwd, Math.min(perScript, remaining), opts.maxOutputBytes)
      if (raw.timedOut && remaining < perScript) {
        out.block = true
        out.reason = deadlineReason(script.file)
        break outer
      }
      const decision = parseHookResult(raw)
      if (decision.warning) out.warnings.push(`${script.file}: ${decision.warning}`)
      if (decision.notice) out.notices.push(`${script.file}: ${decision.notice}`)
      if (decision.additionalContext) contexts.push(decision.additionalContext)
      if (decision.block) {
        out.block = true
        out.reason = `[claude-hook-bridge] ${script.file}: ${decision.reason}`
        break outer
      }
    }
  }
  if (contexts.length) out.additionalContext = contexts.join("\n")
  return out
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

function onPath(tool: string, pathVar: string | undefined): boolean {
  for (const dir of (pathVar ?? "").split(":")) {
    if (!dir) continue
    try {
      const p = join(dir, tool)
      if (statSync(p).isFile()) {
        accessSync(p, constants.X_OK)
        return true
      }
    } catch {}
  }
  return false
}
