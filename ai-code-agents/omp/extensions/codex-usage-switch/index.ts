// omp wiring for the codex-usage-switch extension. ChatGPT/Codex stays the default; when Codex has 20% or
// less left in its 5-hour window or 10% or less in its 7-day window (staggered per slot: mid 30/20, high 25/15), the main session moves to the Claude
// model named in retry.fallbackChains and moves back once both windows are above their line plus a margin.
//
// - Checks run at session start and before each new prompt (the `input` event), never in the middle of a
//   turn, and are skipped while the session is busy. Subagents get a `before_subagent_spawn` check; they
//   never change the parent's model.
// - Usage comes from omp's own cache (authStorage.usage.reports, the call behind `omp usage`), so this adds
//   no polling of its own.
// - Any error is swallowed: a prompt is never blocked and the model is left as it is.
// Off switches: OMP_CODEX_USAGE_SWITCH=off in the environment (this extension is not loaded at all), and the
// /codex-guard command (off for a set time, then on again; read at every prompt and spawn, see ../codex-guard/).
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { closeSync, constants, fstatSync, opendirSync, openSync, readFileSync, readSync, statSync } from "node:fs"
import { defaultGuardPath, readGuard, resolveGuardMs } from "../codex-guard/state.ts"
import { CODEX_PROVIDER, DEFAULT_THRESHOLDS, expandPatterns, newState, parseSelector, resolveSlotThresholds, slotOf, step, subagentChoice, type Slot, type State, type Thresholds } from "./decide.ts"

export type Deps = {
  env?: Record<string, string | undefined>
  now?: () => number
  readReports?: (ctx: any, provider: string) => Promise<any[]>
  readChains?: (ctx: any) => Promise<unknown>
  readRoles?: (ctx: any) => Promise<Record<string, unknown> | undefined>
  readThresholds?: (ctx: any) => Promise<unknown> // the raw `codexUsageSwitch` section of config.yml
  guardPath?: string // the /codex-guard state file (see ../codex-guard/state.ts)
}

type Pi = {
  on: (event: string, handler: (event: any, ctx: any) => unknown) => void
  setModel?: (model: any) => Promise<boolean> | boolean
  getThinkingLevel?: () => string | undefined
  setThinkingLevel?: (level: string) => unknown
}

// Reports come from omp's usage cache; the timeout bounds a cold fetch so a prompt is never held up long.
export const defaultReports = async (ctx: any, provider: string): Promise<any[]> => {
  const out = await ctx?.modelRegistry?.authStorage?.usage?.reports?.({ provider, background: true, signal: AbortSignal.timeout(4000) })
  return Array.isArray(out) ? out.filter((r) => r?.provider === provider) : []
}

// Read-only look at the live config.yml (never written here); undefined when it cannot be read.
const readConfig = (): any => {
  const dir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent")
  const yaml = (globalThis as any).Bun?.YAML
  if (!yaml) return undefined
  return yaml.parse(readFileSync(join(dir, "config.yml"), "utf8"))
}

export const defaultChains = async (): Promise<unknown> => readConfig()?.retry?.fallbackChains

export const defaultThresholds = async (): Promise<unknown> => readConfig()?.codexUsageSwitch

// ---- Reading the agents' `model:` lines (read-only) ----
// omp reads an agent file as YAML frontmatter, needs a `name` and a `description`, and takes `model` as a string or
// a list of strings. This reads just those fields; there is no YAML parser in this repo, so the forms omp's own
// agent files use are handled here: a plain, "double" or 'single' quoted scalar, an inline `[a, b]` list, a block
// list (`- a` lines), and a trailing ` # comment` (a '#' inside quotes or glued to a word is part of the value).
// A value it cannot read (an unterminated quote or bracket, no value) gives no line for that agent.

// `text` up to a ` #` comment that sits outside quotes; undefined when a quote is left open.
function stripComment(text: string): string | undefined {
  let quote = ""
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) {
      if (c === "\\" && quote === '"') i++
      else if (c === quote) quote = ""
    } else if ((c === '"' || c === "'") && (i === 0 || /[\s\[,]/.test(text[i - 1]))) quote = c
    else if (c === "#" && (i === 0 || /\s/.test(text[i - 1]))) return text.slice(0, i).trim()
  }
  return quote ? undefined : text.trim()
}

// One scalar: quotes removed, or undefined when it is empty or its quote is not closed.
function scalar(raw: string): string | undefined {
  const t = raw.trim()
  const q = t[0]
  if (q === '"' || q === "'") {
    if (t.length < 2 || !t.endsWith(q)) return undefined
    const inner = t.slice(1, -1)
    return q === '"' ? inner.replace(/\\(["\\])/g, "$1") : inner.replace(/''/g, "'")
  }
  return t || undefined
}

// The items of an inline list `[a, "b, c"]`, split on commas outside quotes; undefined when it is not closed.
function inlineList(text: string): string[] | undefined {
  if (!text.endsWith("]")) return undefined
  const items: string[] = []
  let cur = ""
  let quote = ""
  for (const c of text.slice(1, -1)) {
    if (quote) {
      if (c === quote) quote = ""
      cur += c
    } else if (c === '"' || c === "'") {
      quote = c
      cur += c
    } else if (c === ",") {
      items.push(cur)
      cur = ""
    } else cur += c
  }
  if (quote) return undefined
  items.push(cur)
  const out = items.map((i) => (i.trim() ? scalar(i) : "")).filter((i) => i !== "")
  return out.every((i) => i !== undefined) ? (out as string[]) : undefined
}

// The value of top-level `key` in a frontmatter block as one comma-joined string, or undefined.
export function frontmatterValue(front: string, key: string): string | undefined {
  const rows = front.split("\n")
  const at = rows.findIndex((r) => r.startsWith(`${key}:`))
  if (at < 0) return undefined
  const rest = stripComment(rows[at].slice(key.length + 1))
  if (rest === undefined) return undefined
  let items: (string | undefined)[]
  if (/^[>|][+-]?\d*$/.test(rest)) {
    // A folded (>) or literal (|) block scalar: the indented lines that follow, as one string.
    const body: string[] = []
    for (const row of rows.slice(at + 1)) {
      if (row.trim() && !/^\s/.test(row)) break
      body.push(row.trim())
    }
    const text = (rest.startsWith(">") ? body.join(" ") : body.join("\n")).trim()
    return text.split(",").map((p) => p.trim()).filter(Boolean).join(", ") || undefined
  }
  if (rest.startsWith("[")) items = inlineList(rest) ?? [undefined]
  else if (rest) items = [scalar(rest)]
  else {
    items = []
    for (const row of rows.slice(at + 1)) {
      const m = /^\s*-\s+(.*)$/.exec(row)
      if (!m) break
      const v = stripComment(m[1])
      items.push(v === undefined ? undefined : scalar(v))
    }
  }
  if (items.length === 0 || items.some((i) => i === undefined)) return undefined
  return (items as string[]).map((i) => i.trim()).filter(Boolean).join(", ") || undefined
}

// Limits on what is read from one agents folder: file size, and how many files. A file over the size limit, or
// beyond the count, is skipped and its agent has no line.
export const MAX_AGENT_FILE_BYTES = 65536
export const MAX_AGENT_FILES = 300
// The listing itself is bounded too: at most this many directory entries are read from one folder. omp loads in
// name order, so a partly read folder cannot give a trustworthy "first 300"; a folder over the limit counts as
// unreadable (no agent lines from it). Far above any real agents folder.
export const MAX_AGENT_DIR_ENTRIES = 5000

// The `.md` file names in `dir`, sorted the way omp loads them, read entry by entry and stopped one past `limit`
// (`truncated`). `entries` is how many directory entries were read. undefined when the folder cannot be opened.
// The handle is always closed.
export function listAgentFiles(dir: string, limit: number = MAX_AGENT_DIR_ENTRIES): { files: string[]; entries: number; truncated: boolean } | undefined {
  let handle: ReturnType<typeof opendirSync> | undefined
  try {
    handle = opendirSync(dir)
    const files: string[] = []
    let entries = 0
    for (let e = handle.readSync(); e !== null; e = handle.readSync()) {
      entries++
      if (entries > limit) return { files: [], entries, truncated: true }
      if (e.name.endsWith(".md")) files.push(e.name)
    }
    return { files: files.sort((a, b) => a.localeCompare(b)), entries, truncated: false }
  } catch {
    return undefined
  } finally {
    try {
      handle?.closeSync()
    } catch {}
  }
}

// The text of a regular file of at most MAX_AGENT_FILE_BYTES, or undefined. The file is opened non-blocking and
// checked through the open descriptor (after symlinks are followed), so a FIFO, a device such as /dev/zero or a
// directory is never read and a swap between check and open cannot make the read wait. Always closes.
function readRegularFile(path: string): string | undefined {
  let fd: number | undefined
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile() || st.size > MAX_AGENT_FILE_BYTES) return undefined
    const buf = Buffer.alloc(Math.min(st.size, MAX_AGENT_FILE_BYTES))
    let got = 0
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, got)
      if (n <= 0) break
      got += n
    }
    return buf.subarray(0, got).toString("utf8")
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {}
    }
  }
}

// name -> `model:` line for the agent files in one folder, as omp loads them: files in localeCompare order, the
// first agent of a name wins, and a file omp would drop (no frontmatter, no name or description, or the reserved
// names `main` and `sub`) is left out; so is an agent with no readable model line, but `names` still lists it so a
// higher-precedence folder hides a lower one's agent of that name. undefined when the folder cannot be listed.
function folderLines(dir: string): { lines: Record<string, string>; names: string[] } | undefined {
  const listing = listAgentFiles(dir)
  if (!listing || listing.truncated) return undefined
  const files = listing.files.slice(0, MAX_AGENT_FILES)
  const lines: Record<string, string> = {}
  const names: string[] = []
  for (const file of files) {
    try {
      const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readRegularFile(join(dir, file)) ?? "")?.[1]?.replace(/\r\n?/g, "\n")
      if (front === undefined) continue
      const name = frontmatterValue(front, "name")
      if (!name || ["main", "sub"].includes(name.trim().toLowerCase())) continue
      if (!frontmatterValue(front, "description") && !/^description:\s*[>|]/m.test(front)) continue
      if (names.includes(name)) continue
      names.push(name)
      const line = frontmatterValue(front, "model")
      if (line) lines[name] = line
    } catch {
      // an unreadable file is skipped
    }
  }
  return { lines, names }
}

// The nearest `<dir>/.omp/agents` directory at or above `cwd`, the way omp finds its project agents.
function projectAgentsDir(cwd: string): string | undefined {
  let dir = cwd
  for (let i = 0; i < 64; i++) {
    const candidate = join(dir, ".omp", "agents")
    try {
      if (statSync(candidate).isDirectory()) return candidate
    } catch {}
    const up = dirname(dir)
    if (up === dir) return undefined
    dir = up
  }
  return undefined
}

// Agent name -> `model:` line, merged the way omp merges agent sources: project agents (the nearest
// `.omp/agents` above `cwd`) first, then the user folder (`dir`, default `<PI_CODING_AGENT_DIR or ~/.omp/agent>/agents`);
// the first folder to define a name wins. Not covered: agents from installed packages or marketplace plugins and
// omp's bundled agents, which need omp's own plugin resolution (see omp/README.md, "Session slots"). Never throws;
// undefined when no folder could be read.
export const readAgentModelLines = (dir?: string, cwd?: string): Record<string, string> | undefined => {
  try {
    const user = dir ?? join(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".omp", "agent"), "agents")
    const projectDir = cwd ? projectAgentsDir(cwd) : undefined
    const folders = [projectDir ? folderLines(projectDir) : undefined, folderLines(user)]
    if (folders.every((f) => f === undefined)) return undefined
    const out: Record<string, string> = {}
    const seen = new Set<string>()
    for (const f of folders) {
      if (!f) continue
      for (const name of f.names) {
        if (seen.has(name)) continue
        seen.add(name)
        if (f.lines[name]) out[name] = f.lines[name]
      }
    }
    return out
  } catch {
    return undefined
  }
}

// The active modelRoles (a preset included), the same compatibility API the hook bridge uses for routing.
export const defaultRoles = async (ctx: any): Promise<Record<string, unknown> | undefined> => {
  const { SettingsManager } = await import("@oh-my-pi/pi-coding-agent")
  const settings = SettingsManager.create(ctx?.cwd ?? process.cwd())
  await settings.reloadFromDisk()
  return settings.getModelRoles()
}

// With a UI the line is a notification; in print or RPC mode it goes to stderr, which leaves stdout alone.
function tell(ctx: any, line: string) {
  try {
    if (ctx?.hasUI && ctx.ui?.notify) ctx.ui.notify(line, "info")
    else if (ctx?.hasUI === false && ctx?.agent?.kind !== "sub") process.stderr.write(`${line}\n`)
  } catch {}
}

const keyOf = (m: any) => (m?.provider && m?.id ? `${m.provider}/${m.id}` : undefined)

export function makeExtension(deps: Deps = {}) {
  return (pi: Pi) => {
    const env = deps.env ?? process.env
    if (env.OMP_CODEX_USAGE_SWITCH === "off") return
    const now = deps.now ?? Date.now
    const readReports = deps.readReports ?? defaultReports
    const readChains = deps.readChains ?? defaultChains
    const readRoles = deps.readRoles ?? defaultRoles
    const readThresholds = deps.readThresholds ?? defaultThresholds
    let state: State = newState()
    let savedThinking: string | undefined
    // Each subagent slot (mid, high, other) keeps its own latch and notices; the parent has `state`.
    let subStates: Partial<Record<Slot, State>> = {}
    let loaded: Record<Slot, Thresholds> | undefined
    let warned = false
    let sawOff = false // this session saw the guard off, so an expiry gets one "back on" line
    const guardPath = deps.guardPath ?? defaultGuardPath(env)

    // Thresholds are read once per session; an invalid config warns once and keeps the defaults.
    const thresholds = async (ctx: any, slot: Slot): Promise<Thresholds> => {
      if (!loaded) {
        try {
          const raw = await readThresholds(ctx)
          const out = resolveSlotThresholds(raw)
          const hours = resolveGuardMs(raw)
          loaded = out.slots
          const warning = [out.warning, hours.warning].filter(Boolean).join(" ")
          if (warning && !warned) {
            warned = true
            tell(ctx, warning)
          }
        } catch {
          loaded = resolveSlotThresholds(undefined).slots
        }
      }
      return loaded[slot] ?? DEFAULT_THRESHOLDS
    }

    // The guard switch right now. Needs the configured duration, so thresholds are loaded first.
    const guardNow = async (ctx: any, say: boolean) => {
      await thresholds(ctx, "orchestrator")
      // The duration is re-read with the state, so a config edit during a session cannot make a valid expiry too far ahead.
      let ms = resolveGuardMs(undefined).ms
      try {
        ms = resolveGuardMs(await readThresholds(ctx)).ms
      } catch {}
      const g = readGuard(guardPath, now(), ms)
      if (g.off) sawOff = true
      else if (sawOff && say) {
        sawOff = false
        if (g.expired) tell(ctx, "ChatGPT guard is back on")
      }
      return g.off
    }

    const check = async (ctx: any, midTurn = false) => {
      if (ctx?.agent?.kind === "sub") return
      try {
        if (!midTurn && typeof ctx?.isIdle === "function" && !ctx.isIdle()) return
        // Read the guard first, for any parent model and before usage is read, so the "back on" line is not lost to
        // an early return (a hand-picked Claude model, unreadable usage). It never changes a model.
        const guardOff = (await guardNow(ctx, true)) || !!ctx?.codexStandby?.isEnabled?.() || ctx?.codexStandby?.enabled === true
        const model = keyOf(ctx?.model)
        if (!model) return
        const isCodex = model.startsWith(`${CODEX_PROVIDER}/`)
        if (!isCodex && !state.switched) {
          // Nothing to decide, but keep track of the model so a later manual pick is told apart.
          state = step(state, { model, reports: [], now: now() }).state
          return
        }
        const reports = [...(await readReports(ctx, CODEX_PROVIDER)), ...(isCodex ? await readReports(ctx, "anthropic") : [])]
        const chain = isCodex ? ((await readChains(ctx)) as any)?.[model] : undefined
        const before = state
        const { state: next, action } = step(state, { model, reports, chain, now: now(), thresholds: await thresholds(ctx, "orchestrator"), guardOff })
        state = next
        if (action.type === "say") return tell(ctx, action.line)
        if (action.type !== "switch" && action.type !== "back") return
        const wanted = action.type === "switch" ? { provider: action.target.provider, id: action.target.id, thinking: action.target.thinking } : (() => {
          const t = parseSelector(action.to)!
          return { provider: t.provider, id: t.id, thinking: savedThinking }
        })()
        const entry = ctx?.modelRegistry?.find?.(wanted.provider, wanted.id)
        if (!entry) {
          state = before
          return
        }
        const level = pi.getThinkingLevel?.()
        if (!(await pi.setModel?.(entry))) {
          state = before
          return
        }
        state = { ...state, lastModel: `${wanted.provider}/${wanted.id}` }
        if (action.type === "switch") savedThinking = level
        if (wanted.thinking) await pi.setThinkingLevel?.(wanted.thinking)
        tell(ctx, action.line)
      } catch {
        // silent by design
      }
    }

    pi.on("session_start", async (_event, ctx) => {
       state = newState()
       ctx?.codexStandby?.setBeforeDispatch?.(() => check(ctx, true))
       savedThinking = undefined
      loaded = undefined
      warned = false
      sawOff = false
      subStates = {}
      await check(ctx)
    })
    pi.on("input", async (_event, ctx) => {
      await check(ctx)
      return undefined
    })
    pi.on("before_subagent_spawn", async (event, ctx) => {
      try {
        const patterns = Array.isArray(event?.patterns) ? event.patterns.filter((p: unknown) => typeof p === "string") : []
        if (patterns.length === 0) return undefined
        // Cheap pre-check on the literal first entry; a role alias needs the roles to know its provider.
        const roles = patterns[0].startsWith(`${CODEX_PROVIDER}/`) ? undefined : await readRoles(ctx)
        const first = expandPatterns(patterns.slice(0, 1), roles)[0]
        if (!first || !first.startsWith(`${CODEX_PROVIDER}/`)) return undefined
        const reports = [...(await readReports(ctx, CODEX_PROVIDER)), ...(await readReports(ctx, "anthropic"))]
        const chains = await readChains(ctx)
        const slot = slotOf(event) // the declared role (event.modelRole); patterns are already resolved ids
        const guardOff = (await guardNow(ctx, false)) || !!ctx?.codexStandby?.isEnabled?.() || ctx?.codexStandby?.enabled === true
        const out = subagentChoice(subStates[slot] ?? newState(), { patterns, roles: roles ?? (await readRoles(ctx)), reports, chains, now: now(), thresholds: await thresholds(ctx, slot), guardOff })
        subStates[slot] = out.state
        if (out.line) tell(ctx, out.line)
        if (!out.target) return undefined
        return { model: [out.target.selector], note: `Codex usage is low; routed to the Claude target from the ${out.source}.` }
      } catch {
        return undefined
      }
    })
  }
}

export default makeExtension()
