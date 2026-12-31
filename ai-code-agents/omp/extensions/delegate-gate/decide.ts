// Delegation mode for omp: the main agent is the orchestrator. It reasons and delegates, and
// runs with a deny-by-default tool allow-list; subagents keep all their tools. This file is the
// pure decision (no omp types, no I/O); index.ts is the thin omp wiring.
import { badBashInput, SEARCH_HELP } from "./bash-allow.ts"
import { OFF_FILE, type OffFile, offSwitchState } from "./off-switch.ts"

const ENV_SWITCH = "OMP_DELEGATE_GATE"

// Coordination tools the main agent keeps. `write` and `edit` stay on the list only so plan mode
// works: decideGate lets them through for local:// plan files and nothing else. `bash` is on the list
// for quick read-only commands only: bash-allow.ts judges each call. No grep or glob: the main agent does not
// search, it hands every lookup to a small worker (SEARCH_HELP).
const COORDINATION_TOOLS = ["read", "bash", "task", "wait", "todo", "ask", "recall", "reflect", "retain", "context_notes", "new_context"]
const LOCAL_ONLY_TOOLS = ["write", "edit"]
export const MAIN_TOOLS: string[] = [...COORDINATION_TOOLS, ...LOCAL_ONLY_TOOLS]
const MAIN_ALLOWED = new Set(COORDINATION_TOOLS.filter((t) => t !== "read" && t !== "bash")) // read and bash have their own checks
const LOCAL_ONLY = new Set(LOCAL_ONLY_TOOLS)

// Tools through which a subagent could reach the off file; their input is searched for its name.
const OFF_GUARD_TOOLS = new Set(["write", "edit", "ast_edit", "bash", "eval", "tts"])

// A local:// plan target (omp's session-local store, where plan files are written; docs:
// resolve-tool-runtime.md, tools/write.md). The docs do not say how the resolver treats a leading
// slash, encoded dots or control characters, so the gate accepts only plain name segments (letters,
// digits, dot, underscore, hyphen; not starting with a dot) separated by single slashes.
const LOCAL_TARGET = /^local:\/\/[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/
function isLocalTarget(path: unknown): path is string {
  return typeof path === "string" && path.length <= 200 && LOCAL_TARGET.test(path)
}

// A message to a live subagent: `write` to exactly `agent://<id>` (tools/write.md; omp's agent:// writer in the binary
// splits the rest of the URL into path, query and fragment, treats `all`, `peers` and a numeric first part as other
// targets, and reads `/model` and `/effort` as session controls). The gate takes one plain id only: a letter, then
// letters, digits, `_` or `-`, at most 64 characters, and not a reserved word in any case. Dotted ids (Parent.Child)
// are refused: the gate cannot tell whether they are this session's. It does not track which ids this session spawned
// (a resumed session would lose the list and block real messages), so omp decides whether the id exists. The message
// text is not checked; the subagent's own hand-back gates still apply to what it does with it.
const AGENT_TARGET = /^agent:\/\/([A-Za-z][A-Za-z0-9_-]{0,63})$/
// `parent` and `main` are omp's aliases for the session's main agent, not subagents.
const AGENT_RESERVED = new Set(["all", "peers", "model", "effort", "parent", "main"])
// Each field is read once, from an own property, and that value is the one judged.
function isAgentMessage(input: Record<string, unknown>): boolean {
  if (!onlyKeys(input, ["i", "path", "content"])) return false
  const own = (key: string): unknown => (Object.hasOwn(input, key) ? input[key] : undefined)
  const intent = own("i")
  const path = own("path")
  const content = own("content")
  if (intent !== undefined && typeof intent !== "string") return false
  if (typeof path !== "string" || typeof content !== "string" || !content.trim()) return false
  const id = AGENT_TARGET.exec(path)?.[1]
  // The off file stays out of a message: a subagent must not be told to make it.
  return id !== undefined && !AGENT_RESERVED.has(id.toLowerCase()) && !namesOffFile({ i: intent, path, content })
}

function unquote(text: string): string {
  const t = text.trim()
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    try {
      const v = JSON.parse(t)
      if (typeof v === "string") return v
    } catch {}
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) return t.slice(1, -1)
  return t
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const onlyKeys = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).every((k) => keys.includes(k))

// The text modes of `edit` (tools/edit.md): hashline `[path#TAG]` sections (with `MV dest`), sloppy
// `@@:open path`, apply_patch `*** Add|Update|Delete File:` / `*** Move to:`, and `# path` sections.
// Returns every path the text names, or undefined when the text does not open with a header the
// gate can parse.
export function textTargets(text: string): string[] | undefined {
  const first = text.split("\n").find((l) => l.trim() !== "")
  // omp reads `# +path` with any run of spaces (edit/magic-sections.ts) and an untagged `[path]` header
  // (tools/hashline-header-path.ts), so both open a text edit.
  if (first === undefined || !/^(\[[^\]\n]+\][ \t]*$|@@:open[ \t]|\*\*\* Begin Patch|# +\S)/.test(first.trimStart())) return undefined
  const paths: string[] = []
  for (const m of text.matchAll(/^[ \t]*\[([^\]\n]+?)#[^\]\n]*\][ \t]*$/gm)) paths.push(m[1])
  // Untagged headers count only when the text opens with one: afterwards a bare `[x]` line is body text.
  if (paths.length === 0 && /^\[[^\]\n]+\][ \t]*$/.test(first.trim())) for (const m of text.matchAll(/^\[([^\]\n]+)\][ \t]*$/gm)) paths.push(m[1])
  for (const m of text.matchAll(/^@@:open[ \t]+(.+?)[ \t]*$/gm)) paths.push(unquote(m[1]))
  for (const m of text.matchAll(/^\*\*\* (?:Add|Update|Delete) File:[ \t]*(.+?)[ \t]*$/gm)) paths.push(unquote(m[1]))
  for (const m of text.matchAll(/^\*\*\* Move to:[ \t]*(.+?)[ \t]*$/gm)) paths.push(unquote(m[1]))
  for (const m of text.matchAll(/^MV[ \t]+(.+?)[ \t]*$/gm)) paths.push(unquote(m[1]))
  if (/^\s*# +\S/.test(text)) for (const m of text.matchAll(/^# +(\S.*?)[ \t]*$/gm)) paths.push(unquote(m[1]))
  return paths
}

// Returns a description of what is wrong with a main-agent write or edit call, or undefined when
// every target is a valid local:// plan target and the input has a shape the gate recognises
// (schemas: tools/write.md, tools/edit.md; `path`/`paths` may be derived fields on edit).
function badWriteInput(tool: string, input: unknown): string | undefined {
  if (!isRecord(input)) return "(unrecognised input)"
  if (tool === "write") {
    if (isAgentMessage(input)) return undefined
    if (!onlyKeys(input, ["path", "content"]) || typeof input.content !== "string") return "(unrecognised write input)"
    return isLocalTarget(input.path) ? undefined : String(input.path)
  }
  if (!onlyKeys(input, ["path", "paths", "old_string", "new_string", "replace_all", "edits", "input"])) return "(unrecognised edit input)"
  const targets: unknown[] = []
  if (input.path !== undefined) targets.push(input.path)
  if (input.paths !== undefined) {
    if (!Array.isArray(input.paths)) return "(unrecognised edit input)"
    targets.push(...input.paths)
  }
  if (input.input !== undefined) {
    if (typeof input.input !== "string" || "edits" in input || "old_string" in input || "new_string" in input) return "(unrecognised edit input)"
    const found = textTargets(input.input)
    if (!found || found.length === 0) return "(no readable target path)"
    targets.push(...found)
  } else if (input.edits !== undefined) {
    if (!Array.isArray(input.edits) || input.edits.length === 0 || input.path === undefined) return "(unrecognised edit input)"
    for (const e of input.edits) {
      if (!isRecord(e) || !onlyKeys(e, ["op", "rename", "diff"])) return "(unrecognised edit input)"
      if (e.rename !== undefined) targets.push(e.rename)
    }
  } else {
    if (typeof input.path !== "string" || typeof input.old_string !== "string" || typeof input.new_string !== "string") return "(unrecognised edit input)"
    if (input.replace_all !== undefined && typeof input.replace_all !== "boolean") return "(unrecognised edit input)"
  }
  if (targets.length === 0) return "(no readable target path)"
  const bad = targets.find((t) => !isLocalTarget(t))
  return bad === undefined ? undefined : String(bad)
}

// Internal read-only schemes a coordinator may read (tools/read.md, "Internal URLs"). Web URLs
// (http, https, www.), file://, ssh://, cfg:// and the schemes that fetch remote data
// (pr://, mr://, issue://, mcp://) are not on the list.
const READ_SCHEMES = new Set(["skill", "local", "agent", "history", "help", "omp", "proc", "memory", "rule", "attachment"])

// `read` also lists directories and takes patterns and queries (tools/read.md): those are searches by another name.
const READ_PATTERN = /[*?[\]{}]/
const DIR_PATH = /(^|\/)\.{0,2}\/?$|\/$/ // "", ".", "..", "/", "a/", "a/.", "a/.."

// Returns a description when a main-agent `read` call is not on a plain file path or an allowed scheme. A directory, a
// glob or a query is reported with SEARCH_HELP in the text, so the caller shows the lookup hint. isDirectory is the
// caller's file system check; where it throws, the read is refused.
function badReadInput(input: unknown, isDirectory?: (path: string) => boolean): string | undefined {
  if (!isRecord(input) || typeof input.path !== "string") return "(unrecognised read input)"
  const path = input.path.trim()
  if (/^www\./i.test(path)) return path
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(path)
  if (m && !READ_SCHEMES.has(m[1].toLowerCase())) return path
  if (READ_PATTERN.test(path)) return `${path} (a glob, pattern or query). ${SEARCH_HELP}`
  if (m) return undefined
  if (DIR_PATH.test(path)) return `${path} (a directory listing). ${SEARCH_HELP}`
  if (isDirectory) {
    let dir: boolean
    try {
      dir = isDirectory(path)
    } catch {
      dir = true
    }
    if (dir) return `${path} (a directory listing). ${SEARCH_HELP}`
  }
  return undefined
}

// Whether the call's input mentions the off file by name. Unreadable input counts as no mention.
function namesOffFile(input: unknown): boolean {
  try {
    return JSON.stringify(input ?? null).includes(OFF_FILE)
  } catch {
    return false
  }
}

// Search tools by name (grep, glob, find, ast_grep, search_code, ...): their refusal carries the lookup hint.
const SEARCH_TOOL = /(^|[_\-.:])(grep|glob|find|search|ripgrep)/i

const FILE_TOOLS = new Set(["write", "edit", "ast_edit"])

// The target paths a file tool call names (tools/write.md, edit.md, ast-edit.md: `path`, `paths`,
// `edits[].rename`, and the paths inside the text edit modes), or undefined when the input has a
// shape the gate cannot read, in which case the caller falls back to matching the whole input.
function fileToolTargets(tool: string, input: unknown): string[] | undefined {
  if (!isRecord(input)) return undefined
  const targets: string[] = []
  const strings = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === "string") && (targets.push(...(v as string[])), true)
  if (tool === "write") {
    if (!onlyKeys(input, ["path", "content"]) || typeof input.path !== "string") return undefined
    targets.push(input.path)
  } else if (tool === "ast_edit") {
    if (!onlyKeys(input, ["ops", "paths"]) || !strings(input.paths)) return undefined
  } else {
    if (!onlyKeys(input, ["path", "paths", "old_string", "new_string", "replace_all", "edits", "input"])) return undefined
    if (input.path !== undefined) {
      if (typeof input.path !== "string") return undefined
      targets.push(input.path)
    }
    if (input.paths !== undefined && !strings(input.paths)) return undefined
    if (input.edits !== undefined) {
      if (!Array.isArray(input.edits)) return undefined
      for (const e of input.edits) {
        if (!isRecord(e)) return undefined
        if (e.rename !== undefined) {
          if (typeof e.rename !== "string") return undefined
          targets.push(e.rename)
        }
      }
    }
    if (input.input !== undefined) {
      if (typeof input.input !== "string") return undefined
      const found = textTargets(input.input)
      if (!found) return undefined
      targets.push(...found)
    }
  }
  return targets.length ? targets : undefined
}

// Whether one target can be the off file: its last segment is the name, or a glob that matches it.
function targetIsOffFile(target: string): boolean {
  const segment = target.trim().replace(/\/+$/, "").split("/").pop() ?? ""
  for (const name of [segment, segment.split(/[:#]/)[0]]) {
    if (name === OFF_FILE) return true
    if (/[*?[{]/.test(name)) {
      try {
        const re = name
          .replace(/[.+^$()|\\]/g, "\\$&")
          .replace(/\*+/g, "[^/]*")
          .replace(/\?/g, "[^/]")
          .replace(/\{([^}]*)\}/g, (_m, a: string) => `(${a.split(",").join("|")})`)
        if (new RegExp(`^${re}$`).test(OFF_FILE)) return true
      } catch {
        return true
      }
    }
  }
  return false
}

// Subagent guard: for the file tools only the target paths count, so editing a file that merely
// mentions the off file is fine. Where the targets cannot be read, the whole input is searched.
function subagentNamesOffFile(tool: string, input: unknown): boolean {
  if (FILE_TOOLS.has(tool)) {
    const targets = fileToolTargets(tool, input)
    if (targets) return targets.some(targetIsOffFile)
  }
  return namesOffFile(input)
}

export type AgentKind = "main" | "sub" | undefined | string

// restricted: the main agent runs on the allow-list. off: the state of the off switches.
export function gateState(args: { env?: Record<string, string | undefined>; offFile?: OffFile; now: number }) {
  if ((args.env ?? {})[ENV_SWITCH] === "off") return { restricted: false, off: "env" as const }
  const off = offSwitchState(args.offFile, args.now)
  return { restricted: off !== "active", off }
}

export function decideGate(args: {
  tool: string
  input: unknown
  // ctx.agent.kind from omp. Only "sub" is a subagent; anything else, including a missing value, is treated as main.
  agentKind: AgentKind
  offFile?: OffFile
  env?: Record<string, string | undefined>
  now: number
  // File system check for main-agent reads: is this path a directory? Optional; the pure checks run without it.
  isDirectory?: (path: string) => boolean
}): { block: boolean; reason?: string } {
  const { tool, input, agentKind } = args
  if (agentKind === "sub") {
    // Defence in depth against drift: a subagent may not name the off file. A text match is not a guarantee.
    if (OFF_GUARD_TOOLS.has(tool) && subagentNamesOffFile(tool, input)) {
      return { block: true, reason: `Delegation gate: ${OFF_FILE} is the owner's switch and may not be created, changed or removed by an agent (off file). The owner turns the gate off by hand from their own terminal.` }
    }
    return { block: false }
  }
  const state = gateState(args)
  // The off file stays protected even while the gate is off: the owner makes it by hand.
  if (!state.restricted) {
    if (OFF_GUARD_TOOLS.has(tool) && namesOffFile(input)) {
      return { block: true, reason: `Delegation gate: ${OFF_FILE} is the owner's switch and may not be created, changed or removed by an agent (off file).` }
    }
    return { block: false }
  }
  let detail: string | undefined
  if (tool === "read") {
    const bad = badReadInput(input, args.isDirectory)
    if (bad === undefined) return { block: false }
    detail = `Blocked read target: ${bad}${bad.includes(SEARCH_HELP) ? "" : ". Delegate this lookup through the task tool to `scout` or `sonic`, which can read cfg:// and web URLs. Do not retry this read in the main session: delegating it is the next step."}`
  } else if (tool === "bash") {
    // The off file's name is refused first, as in the gate-off state; the allow-list judges the rest.
    const bad = namesOffFile(input) ? `the command names ${OFF_FILE}, the owner's switch` : badBashInput(input)
    if (bad === undefined) return { block: false }
    detail = `Blocked bash call: ${bad}${bad.includes(SEARCH_HELP) ? "" : ". The main agent's bash is read-only: quick git status, git diff --stat, git log -n N, gh pr view and similar, one short command line with | && || ; only."}`
  } else if (MAIN_ALLOWED.has(tool)) return { block: false }
  else if (LOCAL_ONLY.has(tool)) {
    const bad = badWriteInput(tool, input)
    if (bad === undefined) return { block: false }
    detail = `Blocked write target: ${bad}. The main agent may write only local:// plan files, or plain text to one of its own subagents as agent://<id> (no suffix, query or other target).`
  } else {
    detail = `Blocked tool: ${tool || "(unnamed)"}. The main agent has read, a read-only bash, task, wait, todo, ask, memory and context tools only.`
    if (SEARCH_TOOL.test(tool)) detail += ` ${SEARCH_HELP}`
  }
  const searching = detail.includes(SEARCH_HELP)
  const lines = [
    searching
      ? "Delegation gate: the main agent is the orchestrator and does not search."
      : tool === "read"
      ? "Delegation gate: the main agent is the orchestrator and delegates lookups."
      : "Delegation gate: the main agent is the orchestrator: its bash is read-only quick checks and it has no edit tools. Hand this to a subagent (task tool, usually the executor agent).",
    detail,
  ]
  if (agentKind !== "main") lines.push("The agent type could not be determined (ctx.agent.kind missing), so it is treated as the main agent.")
  if (state.off === "invalid") lines.push(`The ${OFF_FILE} file is dated in the future (invalid) and is ignored; touch it again to renew.`)
  if (state.off === "expired") lines.push(`The ${OFF_FILE} escape hatch expired (older than 12 hours) and is ignored; touch it again to renew.`)
  lines.push(`Off switch, only when the owner asks: touch ~/.omp/agent/${OFF_FILE} (valid 12 hours; takes effect at the next turn) or set ${ENV_SWITCH}=off.`)
  return { block: true, reason: lines.join("\n") }
}
