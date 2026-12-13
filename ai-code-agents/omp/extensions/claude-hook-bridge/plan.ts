// Maps an omp tool call (not bash) to the Claude-shaped payloads the bridged scripts expect, and
// says which scripts judge it. Pure apart from reading file metadata for `read`. A call of a gated
// kind whose arguments cannot be judged is blocked; a tool no gate covers is skipped.
// Argument names come from omp://tools/<tool>.md and the omp source (see README, "Hook bridge").
import { statSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { textTargets } from "../delegate-gate/decide.ts"
import { SCRIPTS, type GateKind } from "./manifest.ts"
import { buildToolPayload, type BridgeAgent } from "./payload.ts"
import type { ChainStep } from "./run.ts"

export type ToolPlan = { kind: "skip" } | { kind: "block"; reason: string } | { kind: "run"; steps: ChainStep[] }
export type PlanArgs = { toolName: string; input: unknown; cwd: string; home?: string; sessionId: string; agent?: BridgeAgent }

const FILE_TOOLS = new Set(["write", "edit", "ast_edit", "apply_patch"])
// omp mints `mcp__<server>_<tool>` (a single underscore); Claude's spelling is `mcp__<server>__<tool>`
// and the model may emit either, so both are read. Names over 64 characters are shortened by omp
// with a hash, so a long name is searched for the tool words instead of matched at its end.
const SQL_NAME = /^mcp__(?:(.+?)_{1,2})?(execute_sql|apply_migration)$/
const SQL_CAPPED = /(execute_sql|apply_migration)/
const MAIL_WORDS = /send|reply|forward|draft/i

// The synthetic Claude name the SQL script matches (`mcp__*__execute_sql`), or undefined.
function sqlToolName(name: string): string | undefined {
  const m = SQL_NAME.exec(name)
  if (m) return `mcp__${m[1] ?? "omp"}__${m[2]}`
  const c = name.length >= 60 ? SQL_CAPPED.exec(name) : null
  return c ? `mcp__omp__${c[1]}` : undefined
}

// The kinds of gate a tool call falls under; empty for a tool no gate covers.
export function gatedKinds(toolName: unknown): GateKind[] {
  if (typeof toolName !== "string") return []
  if (toolName === "bash") return ["bash"]
  if (FILE_TOOLS.has(toolName)) return ["file-write"]
  if (toolName === "read") return ["read"]
  if (toolName === "task") return ["task"]
  if (!toolName.startsWith("mcp__")) return []
  const kinds: GateKind[] = []
  if (sqlToolName(toolName)) kinds.push("mcp-sql")
  if (MAIL_WORDS.test(toolName.slice("mcp__".length))) kinds.push("mcp-mail")
  return kinds
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const isText = (v: unknown): v is string => typeof v === "string" && v.trim() !== ""
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//

type Normalized = { kind: "disk"; path: string } | { kind: "internal" } | { kind: "bad"; why: string }

// What omp does to a path argument before touching the disk (path-utils.ts expandPath): a copied
// `[path#TAG]` wrapper, a stray leading colon, the `@` shorthand, odd spaces, file:// and ~. Internal
// URLs (local://, agent://, omp://, ...) and web URLs are not files on disk. A relative path resolves
// against the session cwd, lexically, as omp does; the scripts then resolve symlinks.
export function normalizeLocalPath(raw: string, cwd: string, home: string | undefined): Normalized {
  let p = raw
  const wrapped = /^\[([^\]]+)#[^\]#]*\]$/.exec(p.trim())
  if (wrapped) p = wrapped[1]
  if (/^:(?=[/\\~]|\.\.?[/\\]|[A-Za-z]:)/.test(p)) p = p.slice(1)
  if (p.startsWith("@")) {
    const rest = p.slice(1)
    if (rest.startsWith("/") || rest === "~" || rest.startsWith("~/") || SCHEME.test(rest)) p = rest
  }
  p = p.replace(/[   -   　]/g, " ")
  if (/^file:\/\//i.test(p)) {
    try {
      p = fileURLToPath(p)
    } catch {
      return { kind: "bad", why: `${raw} is not a valid file:// URL` }
    }
  } else if (SCHEME.test(p) || /^www\./i.test(p)) {
    return { kind: "internal" }
  }
  if (p === "~" || p.startsWith("~/")) {
    if (!home) return { kind: "bad", why: `${raw} starts with ~ but HOME is not set` }
    p = home + p.slice(1)
  }
  if (!p.trim() || p.includes("\0")) return { kind: "bad", why: "the path is empty or holds a NUL byte" }
  return { kind: "disk", path: resolve(cwd, p) }
}

const blockPlan = (tool: string, what: string): ToolPlan => ({ kind: "block", reason: `[claude-hook-bridge] this ${tool} call ${what}, so the Claude hooks cannot check it and it is blocked. Retry with arguments in the documented shape.` })

// The raw target paths of a file-writing call: the documented fields (`path`, `paths`, `edits[].rename`),
// the fields omp derives from the edit text, and every header the edit text itself names. Undefined
// when the input has a shape that cannot be read, or names no target at all.
function fileTargets(tool: string, input: unknown): string[] | undefined {
  if (!isRecord(input)) return undefined
  const out: string[] = []
  const add = (v: unknown): boolean => (isText(v) ? (out.push(v), true) : false)
  for (const key of ["path", "_path"]) if (input[key] !== undefined && !add(input[key])) return undefined
  if (input.paths !== undefined) {
    if (!Array.isArray(input.paths) || !input.paths.every(add)) return undefined
  }
  if (tool === "edit" || tool === "apply_patch") {
    if (input.edits !== undefined) {
      if (!Array.isArray(input.edits)) return undefined
      for (const e of input.edits) {
        if (!isRecord(e)) return undefined
        if (e.rename !== undefined && !add(e.rename)) return undefined
      }
    }
    for (const key of ["input", "_input"]) {
      const text = input[key]
      if (text === undefined) continue
      if (typeof text !== "string") return undefined
      for (const t of textTargets(text) ?? []) add(t)
    }
  }
  return out.length ? out : undefined
}

function planFiles(a: PlanArgs): { skip: true } | { block: string } | { payloads: Record<string, unknown>[] } {
  const targets = fileTargets(a.toolName, a.input)
  if (!targets) return { block: "names no file target it can read" }
  const seen = new Set<string>()
  for (const raw of targets) {
    const n = normalizeLocalPath(raw, a.cwd, a.home)
    if (n.kind === "bad") return { block: `has a target that cannot be judged (${n.why})` }
    if (n.kind === "disk") seen.add(n.path)
  }
  const tool = a.toolName === "write" ? "Write" : "Edit"
  const payloads = [...seen].map((file_path) => buildToolPayload({ toolName: tool, toolInput: { file_path }, sessionId: a.sessionId, agent: a.agent }))
  return payloads.length ? { payloads } : { skip: true }
}

// --- read ---
const KEYWORD = /^(raw|img|conflicts)$/i
const PIECE = /^(?:-\d+|L?\d+|L?\d+(?:[-+]|\.\.)L?\d*)$/i
const isSelector = (seg: string) => KEYWORD.test(seg) || (seg.split(",").filter(Boolean).length > 0 && seg.split(",").filter(Boolean).every((p) => PIECE.test(p)))

// How many lines the selectors ask for, or undefined when that is unbounded (open-ended, a bare line
// number, no line range at all) or cannot be read. `:17:raw` is the one bare number that means one line.
function selectedLines(sels: string[]): number | undefined {
  const raw = sels.some((s) => s.toLowerCase() === "raw")
  const pieces = sels.filter((s) => !KEYWORD.test(s)).flatMap((s) => s.split(",")).filter(Boolean)
  if (!pieces.length) return undefined
  let total = 0
  for (const piece of pieces) {
    let m: RegExpExecArray | null
    if ((m = /^-(\d+)$/.exec(piece))) total += Number(m[1])
    else if ((m = /^L?(\d+)\+(\d+)$/i.exec(piece))) total += Number(m[2])
    else if ((m = /^L?(\d+)(?:-|\.\.)L?(\d+)$/i.exec(piece))) {
      const n = Number(m[2]) - Number(m[1]) + 1
      if (n < 1) return undefined
      total += n
    } else if (/^L?\d+$/i.test(piece) && raw && pieces.length === 1) total += 1
    else return undefined
  }
  return total > 0 ? total : undefined
}

const isFile = (p: string) => {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

// The read tool takes one `path` with the line range inline (`file:10-60`). The Claude gate wants
// `file_path` and `limit`, so the selector is peeled off (a literal file of that exact name wins, as
// in omp) and a bounded range becomes the limit.
function planRead(a: PlanArgs): { skip: true } | { block: string } | { payload: Record<string, unknown> } {
  const input = a.input
  if (!isRecord(input) || !isText(input.path)) return { block: "has no string `path`" }
  if (Object.keys(input).some((k) => k !== "path")) return { block: "carries arguments besides `path` (a line range goes inline, as path:10-60)" }
  const n = normalizeLocalPath(input.path, a.cwd, a.home)
  if (n.kind === "internal") return { skip: true }
  if (n.kind === "bad") return { block: `has a path that cannot be judged (${n.why})` }
  const make = (file: string, limit?: number) =>
    buildToolPayload({ toolName: "Read", toolInput: limit === undefined ? { file_path: file } : { file_path: file, limit }, sessionId: a.sessionId, agent: a.agent })
  if (isFile(n.path)) return { payload: make(n.path) }
  // Not a file under that exact name: peel selectors off the right.
  let base = n.path
  const q = base.indexOf("?")
  if (q > 0) base = base.slice(0, q)
  const sels: string[] = []
  for (;;) {
    const i = base.lastIndexOf(":")
    if (i <= 0 || !isSelector(base.slice(i + 1))) break
    sels.unshift(base.slice(i + 1))
    base = base.slice(0, i)
  }
  if (base !== n.path && isFile(base)) return { payload: make(base, selectedLines(sels)) }
  return { payload: make(n.path) }
}

// --- task ---
// One unit per subagent: the batch shape `{ context?, tasks: [{ task | steps, agent? }] }` or the flat
// shape `{ task | steps, agent? }`. The brief the subagent gets is the shared context plus the task.
function planTask(a: PlanArgs): { block: string } | { payloads: Record<string, unknown>[] } {
  const input = a.input
  if (!isRecord(input)) return { block: "has no object input" }
  if (input.context !== undefined && typeof input.context !== "string") return { block: "has a `context` that is not a string" }
  const context = typeof input.context === "string" && input.context.trim() ? input.context : undefined
  const units: Record<string, unknown>[] = []
  if (input.tasks !== undefined) {
    if (!Array.isArray(input.tasks) || input.tasks.length === 0 || !input.tasks.every(isRecord)) return { block: "has `tasks` that is not a non-empty list of objects" }
    units.push(...(input.tasks as Record<string, unknown>[]))
  }
  if (input.task !== undefined || input.steps !== undefined || input.tasks === undefined) units.push(input)
  const payloads: Record<string, unknown>[] = []
  for (const u of units) {
    let text: string | undefined
    if (typeof u.task === "string") text = u.task
    else if (Array.isArray(u.steps) && u.steps.length && u.steps.every((s) => typeof s === "string")) text = (u.steps as string[]).join("\n")
    if (text === undefined || !text.trim()) return { block: "has a task with no non-empty `task` text or `steps`" }
    const agent = typeof u.agent === "string" && u.agent ? u.agent : typeof input.agent === "string" && input.agent ? input.agent : undefined
    const toolInput: Record<string, unknown> = { prompt: context ? `${context}\n\n${text}` : text }
    if (agent) toolInput.subagent_type = agent
    payloads.push(buildToolPayload({ toolName: "Task", toolInput, sessionId: a.sessionId, agent: a.agent }))
  }
  return { payloads }
}

// The scripts for these kinds, in chain order, each with its payloads.
function stepsFor(byKind: Map<GateKind, Record<string, unknown>[]>): ChainStep[] {
  const steps: ChainStep[] = []
  for (const script of SCRIPTS) {
    const kind = script.kinds?.find((k) => byKind.has(k))
    if (kind) steps.push({ script, payloads: byKind.get(kind) as Record<string, unknown>[] })
  }
  return steps
}

export function planToolCall(a: PlanArgs): ToolPlan {
  const kinds = gatedKinds(a.toolName)
  if (kinds.length === 0) return { kind: "skip" }
  const byKind = new Map<GateKind, Record<string, unknown>[]>()
  for (const kind of kinds) {
    if (kind === "file-write") {
      const p = planFiles(a)
      if ("block" in p) return blockPlan(a.toolName, p.block)
      if ("payloads" in p) byKind.set(kind, p.payloads)
    } else if (kind === "read") {
      const p = planRead(a)
      if ("block" in p) return blockPlan(a.toolName, p.block)
      if ("payload" in p) byKind.set(kind, [p.payload])
    } else if (kind === "task") {
      const p = planTask(a)
      if ("block" in p) return blockPlan(a.toolName, p.block)
      byKind.set(kind, p.payloads)
    } else if (kind === "mcp-sql" || kind === "mcp-mail") {
      if (!isRecord(a.input)) return blockPlan(a.toolName, "has arguments that are not an object")
      const name = kind === "mcp-sql" ? (sqlToolName(a.toolName) as string) : a.toolName
      byKind.set(kind, [buildToolPayload({ toolName: name, toolInput: a.input, sessionId: a.sessionId, agent: a.agent })])
    }
  }
  const steps = stepsFor(byKind)
  return steps.length ? { kind: "run", steps } : { kind: "skip" }
}
