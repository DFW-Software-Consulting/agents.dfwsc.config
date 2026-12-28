// Maps an omp tool call (not bash) to the Claude-shaped payloads the bridged scripts expect, and
// says which scripts judge it. Pure apart from reading file metadata for `read`. A call of a gated
// kind whose arguments cannot be judged is blocked; a tool no gate covers is skipped.
// Argument names come from omp://tools/<tool>.md and the omp source (see README, "Hook bridge").
import { existsSync, realpathSync, statSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { textTargets } from "../delegate-gate/decide.ts"
import { SCRIPTS, type GateKind } from "./manifest.ts"
import { buildToolPayload, type BridgeAgent } from "./payload.ts"
import type { ChainStep } from "./run.ts"
import { taskRoutingProblem, type TaskRouting } from "./task-routing.ts"

export type ToolPlan = { kind: "skip" } | { kind: "block"; reason: string } | { kind: "run"; steps: ChainStep[] }
export type PlanArgs = { toolName: string; input: unknown; cwd: string; home?: string; sessionId: string; agent?: BridgeAgent; taskRouting?: TaskRouting }

const FILE_TOOLS = new Set(["write", "edit", "ast_edit", "apply_patch"])
// omp mints `mcp__<server>_<tool>` (a single underscore); Claude's spelling is `mcp__<server>__<tool>`
// and the model may emit either, so both are read. Names over 64 characters are shortened by omp
// with a hash, so a long name is searched for the tool words instead of matched at its end.
const SQL_NAME = /^mcp__(?:(.+?)_{1,2})?(execute_sql|apply_migration)$/
const SQL_CAPPED = /(execute_sql|apply_migration)/
// Tools that run arbitrary commands, or push and open PRs, from omp's own code: no tool_call path reaches the
// bash hooks for them (git-guard, commit-gate, checks-gate, pr-gate, merge-gate, public-text gate), so they are
// refused and the work goes through bash. `eval` (Python/JS cells), `debug` (launches any program) and `ssh`.
const SHELL_TOOLS = new Set(["eval", "debug", "ssh"])
// vibe mode (vibe.ts) starts and steers separate worker sessions. Whether a worker loads this extension could not be
// confirmed, so spawning or messaging one is refused; vibe_wait, vibe_kill and vibe_list start nothing.
const WORKER_TOOLS = new Set(["vibe_spawn", "vibe_send"])
// github and gitlab: only these read operations pass (names from omp 19.6.0, tools/gh.ts and tools/gl.ts). Any
// other operation, including one a later omp adds, is refused.
const READ_OPS: Record<string, Set<string>> = {
  github: new Set(["repo_view", "file_read", "search_issues", "search_prs", "search_code", "search_commits", "search_repos", "run_watch"]),
  gitlab: new Set(["repo_view", "file_read", "issue_view", "mr_discussions", "search_mrs", "search_issues", "search_code", "search_commits", "search_projects", "pipeline_list", "pipeline_view", "pipeline_watch", "job_log"]),
}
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
  if (toolName === "grep" || toolName === "ast_grep") return ["secret-path"]
  if (FILE_TOOLS.has(toolName)) return ["file-write"]
  if (toolName === "read") return ["read"]
  // The lsp tool writes files for rename, rename_file and code actions applied (lsp/tool.ts); planLsp tells which.
  if (toolName === "lsp") return ["file-write"]
  if (toolName === "task") return ["task"]
  if (SHELL_TOOLS.has(toolName) || WORKER_TOOLS.has(toolName) || Object.hasOwn(READ_OPS, toolName)) return ["blocked"]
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

// omp splits one path argument of `read` and of the search tools (ast_edit) on `;`, `,` or whitespace when no
// file has the literal name, and expands braces (tools/path-utils.ts splitDelimitedPathEntry). The bridge cannot
// know which split omp settles on, so it judges every part of every split. A literal that exists is one path.
function braceExpand(s: string): string[] {
  const open = s.indexOf("{")
  if (open < 0) return [s]
  let depth = 0
  let close = -1
  const commas: number[] = []
  for (let i = open; i < s.length; i++) {
    if (s[i] === "{") depth++
    else if (s[i] === "}" && --depth === 0) {
      close = i
      break
    } else if (s[i] === "," && depth === 1) commas.push(i)
  }
  if (close < 0 || commas.length === 0) return braceExpand(s.slice(open + 1)).map((r) => s.slice(0, open + 1) + r)
  const bounds = [open, ...commas, close]
  const out: string[] = []
  for (let i = 0; i + 1 < bounds.length; i++) {
    for (const r of braceExpand(s.slice(0, open) + s.slice(bounds[i] + 1, bounds[i + 1]) + s.slice(close + 1))) out.push(r)
    if (out.length > 256) throw new Error("too many brace alternatives")
  }
  return out
}

function scopeEntries(raw: string, cwd: string, home: string | undefined): string[] {
  const n = normalizeLocalPath(raw, cwd, home)
  if (n.kind !== "disk" || existsSync(n.path)) return [raw]
  const parts = new Set<string>()
  for (const sep of [/;/, /,/, /\s+/]) {
    const ps = raw.split(sep).map((x) => x.trim()).filter(Boolean)
    if (ps.length > 1) for (const p of ps) parts.add(p)
  }
  return (parts.size ? [...parts] : [raw]).flatMap(braceExpand)
}

// --- lsp ---
// rename and rename_file apply their edits unless `apply` is false; code_actions only when `apply` is true. The
// files the edits reach cannot be known up front, so the project root (the session directory) is judged too.
function planLsp(a: PlanArgs): { skip: true } | { block: string } | { payloads: Record<string, unknown>[] } {
  const input = a.input
  if (!isRecord(input) || typeof input.action !== "string") return { block: "has no string `action`" }
  const action = input.action
  const writes = ((action === "rename" || action === "rename_file") && input.apply !== false) || (action === "code_actions" && input.apply === true)
  if (!writes) return { skip: true }
  const targets: string[] = [a.cwd]
  let source: string | undefined
  if (isText(input.file) && input.file !== "*") {
    const n = normalizeLocalPath(input.file, a.cwd, a.home)
    if (n.kind === "bad") return { block: `has a file that cannot be judged (${n.why})` }
    if (n.kind === "disk") {
      source = n.path
      targets.push(n.path)
    }
  }
  if (action === "rename_file" && isText(input.new_name)) {
    if (/[\\/]/.test(input.new_name)) {
      const n = normalizeLocalPath(input.new_name, a.cwd, a.home)
      if (n.kind === "bad") return { block: `has a destination that cannot be judged (${n.why})` }
      if (n.kind === "disk") targets.push(n.path)
    } else if (source) targets.push(resolve(dirname(source), input.new_name))
  }
  const payloads = [...new Set(targets)].map((file_path) => buildToolPayload({ toolName: "Edit", toolInput: { file_path }, sessionId: a.sessionId, agent: a.agent }))
  return { payloads }
}

// `apply_patch` run as a shell command: omp hands the patch to its apply_patch tool without a tool_call for
// the edit (tools/bash.ts, tools/bash-apply-patch.ts), so the patched paths are judged here as a file edit.
const APPLY_PATCH_COMMAND = /^\s*apply_patch(?:\s|$)/
const HEREDOC = /^\s*apply_patch\s*<<-?\s*(['"]?)([A-Za-z_][\w-]*)\1[ \t]*\n([\s\S]*?)\n[ \t]*\2[ \t]*\s*$/
const SINGLE_QUOTED = /^\s*apply_patch\s+'([^']*)'\s*$/
const DOUBLE_QUOTED = /^\s*apply_patch\s+"((?:[^"\\]|\\[\s\S])*)"\s*$/
export function planShellPatch(command: string, a: Omit<PlanArgs, "toolName" | "input">): ToolPlan | undefined {
  if (!APPLY_PATCH_COMMAND.test(command)) return undefined
  const text = HEREDOC.exec(command)?.[3] ?? SINGLE_QUOTED.exec(command)?.[1] ?? DOUBLE_QUOTED.exec(command)?.[1]?.replace(/\\([\\"$`\n])/g, (_, c: string) => (c === "\n" ? "" : c))
  if (text === undefined) return { kind: "block", reason: "[claude-hook-bridge] this bash command runs apply_patch in a form with no patch text the bridge can read, so the file hooks cannot check it and it is blocked. Call the apply_patch tool, or pass the patch as a heredoc." }
  return planToolCall({ ...a, toolName: "apply_patch", input: { input: text } })
}

function planFiles(a: PlanArgs): { skip: true } | { block: string } | { payloads: Record<string, unknown>[] } {
  if (a.toolName === "lsp") return planLsp(a)
  const targets = fileTargets(a.toolName, a.input)
  if (!targets) return { block: "names no file target it can read" }
  const seen = new Set<string>()
  let expanded: string[]
  try {
    // Only the search tool takes a list in one string; a write or edit path is one literal path.
    expanded = a.toolName === "ast_edit" ? targets.flatMap((t) => scopeEntries(t, a.cwd, a.home)) : targets
  } catch (e) {
    return { block: `has a path list the bridge cannot expand (${e instanceof Error ? e.message : String(e)})` }
  }
  for (const raw of expanded) {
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
// Secret path policy is deliberately filename-only: it never opens or searches file contents.
// Template suffixes are documented safe fixtures, while ordinary .env variants remain protected.
const TEMPLATE_SUFFIX = /\.(?:example|template|sample)$/i
const SECRET_BASENAMES = new Set([".dev.vars", ".npmrc", ".netrc", ".pgpass", ".git-credentials", ".aws", ".envrc", ".env~"])
const isProtectedName = (name: string) => {
  const lower = name.toLowerCase()
  if (TEMPLATE_SUFFIX.test(name)) return false
  if (lower === ".env" || lower.startsWith(".env.") || lower === ".env*") return true
  if (lower.startsWith(".dev.vars.")) return true
  if (SECRET_BASENAMES.has(lower)) return true
  if (lower.endsWith(".tfvars") || lower.endsWith(".tfvars.json")) return true
  if (/^service-account.*\.json$/i.test(name)) return true
  return false
}
const protectedPath = (path: string): boolean => {
  const candidates = new Set([path])
  try { candidates.add(realpathSync(path)) } catch {}
  for (const candidate of candidates) {
    const parts = candidate.split(/[\\/]+/)
    if (parts.some(isProtectedName)) return true
    for (let i = 0; i + 1 < parts.length; i++) {
      if (parts[i].toLowerCase() === ".aws" && parts[i + 1].toLowerCase() === "credentials") return true
    }
  }
  return false
}
const selectorless = (raw: string): string => {
  let base = raw
  const q = base.indexOf("?")
  if (q > 0) base = base.slice(0, q)
  for (;;) {
    const i = base.lastIndexOf(":")
    if (i <= 0 || !isSelector(base.slice(i + 1))) return base
    base = base.slice(0, i)
  }
}
const secretPathInputs = (a: PlanArgs): { paths: string[]; broad: boolean } | undefined => {
  if (a.toolName === "read") {
    if (!isRecord(a.input) || !isText(a.input.path)) return undefined
    return { paths: [a.input.path], broad: false }
  }
  if (a.toolName !== "grep" && a.toolName !== "ast_grep") return undefined
  if (!isRecord(a.input)) return undefined
  const values: string[] = []
  for (const key of ["path", "paths", "directory"]) {
    const value = a.input[key]
    if (typeof value === "string" && value.trim()) values.push(value)
    else if (Array.isArray(value) && value.every(isText)) values.push(...value)
  }
  const broad = a.toolName === "grep" && a.input.gitignore === false
  return { paths: values, broad }
}
const hasGlob = (path: string): boolean => /[*?{}\[\]]/.test(path)
export function secretPathProblem(a: PlanArgs): string | undefined {
  const selected = secretPathInputs(a)
  if (!selected) return undefined
  const parts = selected.paths.flatMap((raw) => {
    try { return scopeEntries(raw, a.cwd, a.home) }
    catch { return [raw] }
  })
  // Native grep accepts `!path` exclusions only for literal paths that do not exist.
  // OMP's grep treats a leading `!` as an exclusion only when the literal path does not exist.
  // ast_grep has no exclusion syntax, so every bang-prefixed path remains a positive scope.
  const isExistingLiteral = (part: string): boolean => {
    const n = normalizeLocalPath(selectorless(part), a.cwd, a.home)
    return n.kind === "disk" && existsSync(n.path)
  }
  const positives = a.toolName === "read"
    ? parts
    : parts.filter((part) => a.toolName !== "grep" || !part.trimStart().startsWith("!") || isExistingLiteral(part))
  const candidates = positives.flatMap((part) => {
    const n = normalizeLocalPath(selectorless(part), a.cwd, a.home)
    return n.kind === "disk" ? [n.path] : []
  })
  if (candidates.some(protectedPath)) return "names a protected credential path"
  // A special-character path is safe only when the exact lexical path exists. Check both that
  // lexical name and its resolved target above before allowing a literal route such as app/[id]/page.tsx.
  if (a.toolName !== "read" && positives.some((part) => {
    const n = normalizeLocalPath(selectorless(part), a.cwd, a.home)
    return n.kind === "disk" && hasGlob(part) && !existsSync(n.path)
  })) {
    return "uses unresolved glob search paths that could reach protected credentials; use an ordinary directory or explicit file instead"
  }
  // Directory traversal cannot be checked safely without an unbounded filesystem walk. Fail closed for
  // gitignore:false directory searches, unresolved paths and globs, while preserving explicit files and
  // ordinary default searches.
  if (selected.broad) {
    if (!positives.length || positives.some((part) => {
      const n = normalizeLocalPath(selectorless(part), a.cwd, a.home)
      return n.kind === "disk" && !existsSync(n.path)
    })) {
      return "uses unresolved search paths with `gitignore: false`; use an ordinary directory or explicit file instead"
    }
    if (candidates.some((path) => {
      try { return statSync(path).isDirectory() } catch { return false }
    })) {
      return "would traverse untrusted directory paths with `gitignore: false`; use an ordinary directory or explicit file instead"
    }
  }
  return undefined
}

// The read tool takes one `path` with the line range inline (`file:10-60`), and also `offset` and `limit`, which
// omp turns into the same inline range (tools/read.ts translateReadRangeArguments). The Claude gate wants
// `file_path` and `limit`, so the selector is peeled off (a literal file of that exact name wins, as in omp) and a
// bounded range becomes the limit. A list in one string (`a;b`) is judged part by part.
const intArg = (v: unknown): number | undefined => {
  const x = typeof v === "string" && /^\s*-?\d+\s*$/.test(v) ? Number(v) : v
  return typeof x === "number" && Number.isInteger(x) ? x : undefined
}
// Lines asked for by `offset` and `limit`, or undefined when unbounded or unreadable.
function offsetLimitLines(offset: unknown, limit: unknown): number | undefined {
  const off = offset === undefined || offset === null ? undefined : intArg(offset)
  const lim = limit === undefined || limit === null ? undefined : intArg(limit)
  if (offset != null && (off === undefined || off === 0)) return undefined
  if (limit != null && (lim === undefined || lim <= 0)) return undefined
  if (off !== undefined && off < 0) return lim === undefined ? -off : undefined
  return lim
}

function planRead(a: PlanArgs): { skip: true } | { block: string } | { payloads: Record<string, unknown>[] } {
  const input = a.input
  if (!isRecord(input) || !isText(input.path)) return { block: "has no string `path`" }
  if (Object.keys(input).some((k) => k !== "path" && k !== "offset" && k !== "limit")) return { block: "carries arguments besides `path`, `offset` and `limit` (any other line range goes inline, as path:10-60)" }
  const extra = offsetLimitLines(input.offset, input.limit)
  const make = (file: string, limit?: number) =>
    buildToolPayload({ toolName: "Read", toolInput: limit === undefined ? { file_path: file } : { file_path: file, limit }, sessionId: a.sessionId, agent: a.agent })
  // One entry: the file it names (selectors peeled) or, when it names no existing file, the path as given.
  const one = (raw: string): { skip: true } | { block: string } | { payload: Record<string, unknown>; exists: boolean } => {
    const n = normalizeLocalPath(raw, a.cwd, a.home)
    if (n.kind === "internal") return { skip: true }
    if (n.kind === "bad") return { block: `has a path that cannot be judged (${n.why})` }
    if (isFile(n.path)) return { payload: make(n.path, extra), exists: true }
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
    if (base !== n.path && isFile(base)) return { payload: make(base, selectedLines(sels) ?? extra), exists: true }
    return { payload: make(n.path, extra), exists: existsSync(n.path) }
  }
  const first = one(input.path)
  if ("skip" in first || "block" in first) return first
  if (first.exists) return { payloads: [first.payload] }
  let parts: string[]
  try {
    parts = scopeEntries(input.path, a.cwd, a.home)
  } catch (e) {
    return { block: `has a path list the bridge cannot expand (${e instanceof Error ? e.message : String(e)})` }
  }
  if (parts.length <= 1 && parts[0] === input.path) return { payloads: [first.payload] }
  const payloads: Record<string, unknown>[] = []
  for (const part of parts) {
    const r = one(part)
    if ("block" in r) return r
    if ("payload" in r) payloads.push(r.payload)
  }
  return payloads.length ? { payloads } : { skip: true }
}

// --- task ---
// OMP can insert a default agent before emitting tool_call, so index.ts also runs
// this check on the original assistant tool arguments, before schema validation.
export function explicitTaskAgentProblem(input: unknown): string | undefined {
  if (!isRecord(input)) return "has no object input"
  if (input.tasks === undefined) return isText(input.agent) ? undefined : "needs an explicit `agent`"
  if (Object.hasOwn(input, "agent")) return "uses a top-level `agent` in a batch; specify `agent` on each `tasks[]` item"
  if (!Array.isArray(input.tasks) || input.tasks.length === 0) return "needs a non-empty list of `tasks`"
  const missing = input.tasks.findIndex((item) => !isRecord(item) || !isText(item.agent))
  if (missing !== -1) return `item ${missing + 1} needs an explicit \`agent\``
}

// One brief per spawn: shared context plus the item's task or ordered steps.
function planTask(a: PlanArgs): { block: string } | { payloads: Record<string, unknown>[] } {
  const explicitProblem = explicitTaskAgentProblem(a.input)
  if (explicitProblem) return { block: explicitProblem }
  const input = a.input as Record<string, unknown>
  const batch = input.tasks !== undefined
  if (batch && (input.task !== undefined || input.steps !== undefined)) return { block: "mixes flat `task` or `steps` with `tasks`; put the brief in each item" }
  // Every problem of the call is collected, so one refusal names them all; the same calls are refused as before.
  const problems: string[] = []
  if (batch && !isText(input.context)) problems.push("needs non-empty shared `context` in a batch")
  if (batch && input.model != null && (typeof input.model !== "string" || input.model.trim())) problems.push("uses a top-level `model` in a batch; select an explicit agent per item instead")
  if (input.context !== undefined && typeof input.context !== "string") problems.push("has a `context` that is not a string")
  const context = typeof input.context === "string" ? input.context.trim() : undefined
  if (!a.taskRouting) return { block: "could not read the effective OMP task routing settings and agent definitions" }
  const units = batch ? input.tasks as Record<string, unknown>[] : [input]
  const payloads: Record<string, unknown>[] = []
  for (const [index, item] of units.entries()) {
    const prefix = batch ? `item ${index + 1} ` : ""
    const agent = (item.agent as string).trim()
    if (item.model != null && (typeof item.model !== "string" || item.model.trim())) {
      problems.push(`${prefix}supplies a per-call \`model\`; this guard checks agent-configured routing only. Omit \`model\`.`)
      continue
    }
    let brief: string | string[]
    if (item.steps === undefined && isText(item.task)) brief = item.task
    else if (item.task === undefined && Array.isArray(item.steps) && item.steps.length && item.steps.every(isText)) brief = item.steps
    else {
      problems.push(`${prefix}needs exactly one of non-empty \`task\` text or a non-empty \`steps\` list, not both and not neither.`)
      continue
    }
    const problem = taskRoutingProblem(a.taskRouting, agent, context, brief)
    if (problem) {
      problems.push(prefix + problem)
      continue
    }
    const text = typeof brief === "string" ? brief : brief.join("\n")
    const toolInput = { prompt: context ? `${context}\n\n${text}` : text, subagent_type: agent }
    payloads.push(buildToolPayload({ toolName: "Task", toolInput, sessionId: a.sessionId, agent: a.agent }))
  }
  if (problems.length === 1) return { block: problems[0] }
  if (problems.length) return { block: `has ${problems.length} problems, fix all before retrying: ${problems.map((p, i) => `(${i + 1}) ${p}`).join(" ")}` }
  return { payloads }
}

// eval, debug, ssh and the write operations of github and gitlab: a reason, or undefined for a call that may pass.
function planBlocked(a: PlanArgs): string | undefined {
  if (SHELL_TOOLS.has(a.toolName)) {
    return `[claude-hook-bridge] the ${a.toolName} tool can run arbitrary commands that the Claude git-safety hooks cannot check, so it is blocked for every agent. Run the command with the bash tool, where the hooks run.`
  }
  if (WORKER_TOOLS.has(a.toolName)) {
    return `[claude-hook-bridge] the ${a.toolName} tool starts or steers a separate worker session that the Claude git-safety hooks may not cover, so it is blocked for every agent. Do the work with the task tool or the bash tool, where the hooks run.`
  }
  const op = isRecord(a.input) ? a.input.op : undefined
  if (typeof op === "string" && READ_OPS[a.toolName]?.has(op)) return undefined
  const shown = typeof op === "string" && op.length <= 40 ? ` operation \`${op}\`` : " call (no readable `op`)"
  return `[claude-hook-bridge] this ${a.toolName}${shown} is not a known read operation. Push, create, update, checkout and every other write go through git and gh with the bash tool, where git-guard, commit-gate, checks-gate, pr-gate, merge-gate and the public-text gate run. Read operations (${[...READ_OPS[a.toolName]].join(", ")}) stay available.`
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
  const secretProblem = secretPathProblem(a)
  if (secretProblem) return { kind: "block", reason: `[claude-hook-bridge] this ${a.toolName} call is blocked because it ${secretProblem}.` }
  const kinds = gatedKinds(a.toolName)
  if (kinds.length === 0) return { kind: "skip" }
  const byKind = new Map<GateKind, Record<string, unknown>[]>()
  for (const kind of kinds) {
    if (kind === "secret-path") {
      // The filename-only guard ran above; retaining this kind keeps native search tools on the bridge boundary.
    } else if (kind === "blocked") {
      const why = planBlocked(a)
      if (why) return { kind: "block", reason: why }
    } else if (kind === "file-write") {
      const p = planFiles(a)
      if ("block" in p) return blockPlan(a.toolName, p.block)
      if ("payloads" in p) byKind.set(kind, p.payloads)
    } else if (kind === "read") {
      const p = planRead(a)
      if ("block" in p) return blockPlan(a.toolName, p.block)
      if ("payloads" in p) byKind.set(kind, p.payloads)
    } else if (kind === "task") {
      const p = planTask(a)
      if ("block" in p) return { kind: "block", reason: `[claude-hook-bridge] Task call: ${p.block}` }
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
