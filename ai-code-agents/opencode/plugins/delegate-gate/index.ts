// Delegation mode for OpenCode, mirroring the Claude Code delegate gate: the
// primary session coordinates and may not write files, directly or through the
// shell. Subagent sessions are never blocked. Code Mode calls reach this hook
// under their own tool ids (input.codemode === true), so `execute` needs no rule.
import { lstatSync, realpathSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path"
import { type OffFile, offFilePath, offSwitchState, readOffFile } from "./off-switch.ts"

export { offSwitchState } from "./off-switch.ts"

const OFF_FILE = "delegate-gate.off"
const ENV_SWITCH = "OPENCODE_DELEGATE_GATE"
const FILE_TOOLS = new Set(["write", "edit", "patch", "apply_patch", "multiedit"])
const SHELL_TOOLS = new Set(["shell", "bash"])
const NULL_TARGETS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty", "/dev/zero"])
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"])
const WRAPPERS = new Set(["env", "command", "exec", "nohup", "time", "sudo", "nice", "builtin", "timeout", "stdbuf"])
// Options of a wrapper that take their value as the next word (a value glued to the option needs no entry).
const WRAPPER_OPT_ARGS: Record<string, Set<string>> = {
  env: new Set(["-u", "-C", "-S", "--unset", "--chdir", "--split-string"]),
  sudo: new Set(["-u", "-g", "-h", "-p", "-C", "-D", "-r", "-t", "-U", "-R", "--user", "--group", "--host", "--prompt", "--chdir"]),
  nice: new Set(["-n", "--adjustment"]),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
}
const XARGS_OPT_ARGS = new Set(["-n", "-I", "-L", "-P", "-s", "-d", "-E", "-a", "-R", "-S", "--max-args", "--replace", "--max-lines", "--max-procs", "--max-chars", "--delimiter", "--eof", "--arg-file"])
const FIND_EXEC = new Set(["-exec", "-execdir", "-ok", "-okdir"])
// Stands in for file names that arrive from another command (xargs input, find's {}): never resolvable.
const FROM_WRAPPER: Word = { text: "(file names from the wrapper)", unresolved: true }
const MAX_DEPTH = 3
const MAX_CACHED_SESSIONS = 500

type Word = { text: string; unresolved: boolean }
type Token = { kind: "word"; word: Word } | { kind: "op"; op: string } | { kind: "redir"; op: string; fd: string }
// A write target. unresolved: the text cannot be turned into a path (unknown variable,
// command substitution, a relative path after cd); such a target is treated as a write
// to a location that is not allowed. cd: the target is relative and a cd came before it.
export type ShellTarget = { path: string; unresolved: boolean; cd?: boolean }
type Scope = { vars: Map<string, string>; home: string; cd: boolean }

const KEYWORDS = new Set(["if", "elif", "while", "until", "then", "do", "else", "!", "time"])
const ASSIGN_CMDS = new Set(["export", "readonly", "local", "declare", "typeset"])
const CD_CMDS = new Set(["cd", "pushd", "popd"])

export function defaultWritablePaths(home = homedir(), tmp = tmpdir()) {
  // The plan entry matches the edit rule of the built-in plan agent (`opencode debug agents`).
  return [join(home, ".opencode", "memory"), join(home, ".opencode", "plan"), tmp]
}

// ---- shell parsing ---------------------------------------------------------

// Index of the ")" matching the "(" at `open`, skipping quoted text; s.length when unterminated.
function closeParen(s: string, open: number): number {
  let depth = 0
  for (let j = open; j < s.length; j++) {
    const c = s[j]
    if (c === "\\") j++
    else if (c === "'") {
      const e = s.indexOf("'", j + 1)
      if (e < 0) return s.length
      j = e
    } else if (c === '"') {
      for (j++; j < s.length && s[j] !== '"'; j++) if (s[j] === "\\") j++
    } else if (c === "(") depth++
    else if (c === ")" && --depth === 0) return j
  }
  return s.length
}

// Heredoc delimiters opened on one line. Quoted text and arithmetic are skipped, so
// '<<X' and $((1<<n)) open nothing. `quote` carries an open quote across lines.
function heredocDelimiters(line: string, quote: string): { delims: string[]; quote: string } {
  const delims: string[] = []
  let i = 0
  while (i < line.length) {
    const c = line[i]
    if (quote) {
      if (c === "\\" && quote === '"') i++
      else if (c === quote) quote = ""
      i++
      continue
    }
    if (c === "\\") i += 2
    else if (c === "'" || c === '"') {
      quote = c
      i++
    } else if (c === "#" && (i === 0 || /\s/.test(line[i - 1]))) break
    else if (c === "(" && line[i + 1] === "(") {
      const end = closeParen(line, i)
      i = end < line.length ? end + 1 : i + 1
    } else if (c === "<" && line[i + 1] === "<") {
      if (line[i + 2] === "<") {
        i += 3
        continue
      }
      let j = i + 2
      if (line[j] === "-") j++
      while (line[j] === " " || line[j] === "\t") j++
      const m = /^(?:'([^']+)'|"([^"]+)"|\\?([^\s;|&<>()'"]+))/.exec(line.slice(j))
      if (m) {
        delims.push(m[1] ?? m[2] ?? m[3])
        j += m[0].length
      }
      i = j
    } else i++
  }
  return { delims, quote }
}

// Drops heredoc bodies so their text is not read as commands. A heredoc whose
// terminator never appears is not dropped: when unsure, the lines are scanned.
function stripHeredocs(command: string) {
  const lines = command.split("\n")
  const out: string[] = []
  let quote = ""
  let i = 0
  while (i < lines.length) {
    const line = lines[i++]
    out.push(line)
    const found = heredocDelimiters(line, quote)
    quote = found.quote
    let k = i
    let ok = found.delims.length > 0
    for (const d of found.delims) {
      while (k < lines.length && lines[k].trim() !== d) k++
      if (k >= lines.length) {
        ok = false
        break
      }
      k++
    }
    if (ok) i = k
  }
  return out.join("\n")
}

function tokenize(command: string): { tokens: Token[]; subs: string[] } {
  const tokens: Token[] = []
  const subs: string[] = []
  let cur = ""
  let unresolved = false
  let started = false
  let i = 0
  const flush = () => {
    if (started) tokens.push({ kind: "word", word: { text: cur, unresolved } })
    cur = ""
    unresolved = false
    started = false
  }
  const atCommandPos = () => {
    const last = tokens[tokens.length - 1]
    return !last || last.kind === "op" || (last.kind === "word" && KEYWORDS.has(last.word.text))
  }
  // $( ... ) or $(( ... )) at command[i]; returns the index after it
  const dollarParen = (at: number) => {
    const close = closeParen(command, at + 1)
    if (command[at + 2] !== "(") subs.push(command.slice(at + 2, close))
    return { text: command.slice(at, close + 1), next: close + 1 }
  }
  const backtick = (at: number) => {
    const j = command.indexOf("`", at + 1)
    const end = j < 0 ? command.length : j
    subs.push(command.slice(at + 1, end))
    return { text: command.slice(at, end + 1), next: end + 1 }
  }
  while (i < command.length) {
    const c = command[i]
    if (c === "\\" && command[i + 1] === "\n") {
      i += 2
      continue
    }
    if (c === "\\") {
      const next = command[i + 1] ?? ""
      if (next === "$" || next === "`") unresolved = true
      cur += next
      started = true
      i += 2
      continue
    }
    if (c === "'") {
      const j = command.indexOf("'", i + 1)
      const end = j < 0 ? command.length : j
      const body = command.slice(i + 1, end)
      cur += body
      if (/\$|`/.test(body)) unresolved = true
      started = true
      i = end + 1
      continue
    }
    if (c === '"') {
      let j = i + 1
      let body = ""
      while (j < command.length && command[j] !== '"') {
        const d = command[j]
        if (d === "\\" && j + 1 < command.length) {
          const next = command[j + 1]
          if (next === "$" || next === "`") unresolved = true
          body += next === '"' || next === "\\" || next === "\n" || next === "$" || next === "`" ? next : d + next
          j += 2
        } else if (d === "$" && command[j + 1] === "(") {
          const sub = dollarParen(j)
          body += sub.text
          unresolved = true
          j = sub.next
        } else if (d === "`") {
          const sub = backtick(j)
          body += sub.text
          unresolved = true
          j = sub.next
        } else {
          body += d
          j++
        }
      }
      cur += body
      started = true
      i = j + 1
      continue
    }
    if (c === "$" && command[i + 1] === "(") {
      const sub = dollarParen(i)
      cur += sub.text
      i = sub.next
      unresolved = true
      started = true
      continue
    }
    if (c === "`") {
      const sub = backtick(i)
      cur += sub.text
      i = sub.next
      unresolved = true
      started = true
      continue
    }
    if (c === "$") {
      cur += c
      started = true
      i++
      continue
    }
    if (c === " " || c === "\t") {
      flush()
      i++
      continue
    }
    if (c === "#" && !started && (i === 0 || /[\s;|&()]/.test(command[i - 1]))) {
      // a comment runs to the end of the line; the newline itself still ends the command
      while (i < command.length && command[i] !== "\n") i++
      continue
    }
    if (c === "(" && command[i + 1] === "(" && !started && atCommandPos()) {
      // (( arithmetic )): comparison operators inside are not redirects
      const close = closeParen(command, i)
      const inner = command.slice(i + 2, close - 1)
      if (close < command.length && command[close - 1] === ")" && !/[;`]|\$\(/.test(inner)) {
        i = close + 1
        continue
      }
    }
    if (c === "\n" || c === ";" || c === "(" || c === ")" || c === "{" && command[i + 1] === " " && !started) {
      flush()
      tokens.push({ kind: "op", op: c === "\n" ? ";" : c })
      i++
      continue
    }
    if (c === "|" || c === "&") {
      const next = command[i + 1]
      if (c === "&" && next === ">") {
        flush()
        const append = command[i + 2] === ">"
        tokens.push({ kind: "redir", op: append ? "&>>" : "&>", fd: "" })
        i += append ? 3 : 2
        continue
      }
      flush()
      const two = next === c ? c + c : c
      tokens.push({ kind: "op", op: two })
      i += two.length
      continue
    }
    if (c === ">" || c === "<") {
      // a leading all-digit word directly attached is the fd number
      let fd = ""
      if (started && /^\d+$/.test(cur)) {
        fd = cur
        cur = ""
        started = false
      } else flush()
      if (c === "<" && command[i + 1] === "<") {
        const triple = command[i + 2] === "<"
        i += triple ? 3 : 2
        if (command[i] === "-") i++
        tokens.push({ kind: "redir", op: triple ? "<<<" : "<<", fd })
        continue
      }
      if (c === "<" && command[i + 1] === "(") {
        // process substitution: an opaque word whose contents are scanned
        const close = closeParen(command, i + 1)
        subs.push(command.slice(i + 2, close))
        cur = command.slice(i, close + 1)
        unresolved = true
        started = true
        i = close + 1
        continue
      }
      let op = c
      i++
      if (c === ">" && (command[i] === ">" || command[i] === "|")) op += command[i++]
      else if (c === ">" && command[i] === "&") op += command[i++]
      else if (c === "<" && command[i] === "&") op += command[i++]
      tokens.push({ kind: "redir", op, fd })
      continue
    }
    cur += c
    started = true
    i++
  }
  flush()
  return { tokens, subs }
}

function expand(word: Word, vars: Map<string, string>, home: string): Word {
  let text = word.text
  let unresolved = word.unresolved
  if (text === "~" || text.startsWith("~/")) text = home + text.slice(1)
  else if (text.startsWith("~")) unresolved = true
  text = text.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (m, a, b) => {
    const name = a ?? b
    const value = name === "HOME" ? home : vars.get(name)
    if (value === undefined) {
      unresolved = true
      return m
    }
    return value
  })
  if (/\$|`/.test(text)) unresolved = true
  return { text, unresolved }
}

// A write target as the scan reports it: relative paths after a cd are unresolved.
function targetOf(w: Word, sc: Scope): ShellTarget {
  if (w.unresolved) return { path: w.text, unresolved: true }
  if (sc.cd && w.text !== "" && !isAbsolute(w.text)) return { path: w.text, unresolved: true, cd: true }
  return { path: w.text, unresolved: false }
}

function assign(word: Word, sc: Scope) {
  const eq = word.text.indexOf("=")
  const name = word.text.slice(0, eq)
  const value = expand({ text: word.text.slice(eq + 1), unresolved: word.unresolved }, sc.vars, sc.home)
  if (value.unresolved) sc.vars.delete(name)
  else sc.vars.set(name, value.text)
}

const ASSIGNMENT = /^[A-Za-z_]\w*=/
const TOO_DEEP: ShellTarget = { path: "(nested command too deep to read)", unresolved: true }

// A single-dash perl option cluster with a lowercase i is in-place editing (-pi, -i.bak, -0777pi).
// Options that take the rest of the cluster as their value (-e, -I, -M, ...) end the cluster.
function perlInPlace(args: Word[]): boolean {
  for (let k = 0; k < args.length; k++) {
    const t = args[k].text
    if (t === "--" || !t.startsWith("-") || t.startsWith("--")) {
      if (t === "--") return false
      continue
    }
    for (const ch of t.slice(1)) {
      if (ch === "i") return true
      if ("eEIMmFxdCVh".includes(ch)) {
        if ((ch === "e" || ch === "E") && t.length === 2) k++ // the script is the next word
        break
      }
    }
  }
  return false
}

function commandTargets(words: Word[], depth: number, sc: Scope): ShellTarget[] {
  const out: ShellTarget[] = []
  let i = 0
  // leading VAR=value assignments
  while (i < words.length && ASSIGNMENT.test(words[i].text)) assign(words[i++], sc)
  // transparent wrappers (env VAR=x cmd, command cmd, exec cmd, ...)
  while (i < words.length && WRAPPERS.has(words[i].text.split("/").pop() ?? "")) {
    const wrapper = words[i].text.split("/").pop() ?? ""
    i++
    while (i < words.length && (words[i].text.startsWith("-") || ASSIGNMENT.test(words[i].text))) {
      i += WRAPPER_OPT_ARGS[wrapper]?.has(words[i].text) ? 2 : 1
    }
    if (wrapper === "timeout" && i < words.length) i++ // the DURATION
  }
  if (i >= words.length) return out
  const name = words[i].text.split("/").pop() ?? ""
  if (ASSIGN_CMDS.has(name)) {
    for (const w of words.slice(i + 1)) if (ASSIGNMENT.test(w.text)) assign(w, sc)
    return out
  }
  if (CD_CMDS.has(name)) {
    sc.cd = true
    return out
  }
  const args = words.slice(i + 1).map((w) => expand(w, sc.vars, sc.home))
  const add = (w: Word) => out.push(targetOf(w, sc))

  if (SHELLS.has(name)) {
    const k = args.findIndex((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a.text))
    if (k >= 0 && args[k + 1]) {
      if (depth < MAX_DEPTH) out.push(...scan(args[k + 1].text, depth + 1, sc))
      else out.push(TOO_DEEP)
    }
    return out
  }
  if (name === "eval") {
    if (depth < MAX_DEPTH) out.push(...scan(args.map((a) => a.text).join(" "), depth + 1, sc))
    else out.push(TOO_DEEP)
    return out
  }
  if (name === "xargs") {
    let k = i + 1
    while (k < words.length && words[k].text.startsWith("-")) k += XARGS_OPT_ARGS.has(words[k].text) ? 2 : 1
    if (k < words.length) out.push(...commandTargets([...words.slice(k), FROM_WRAPPER], depth, sc))
    return out
  }
  if (name === "find") {
    for (let k = i + 1; k < words.length; k++) {
      if (!FIND_EXEC.has(words[k].text)) continue
      let end = k + 1
      while (end < words.length && words[end].text !== ";" && words[end].text !== "+") end++
      const inner = words.slice(k + 1, end).map((w) => (w.text === "{}" ? FROM_WRAPPER : w))
      if (inner.length) out.push(...commandTargets(inner, depth, sc))
      k = end
    }
    return out
  }
  if (name === "tee") {
    for (const a of args) if (!a.text.startsWith("-")) add(a)
    return out
  }
  if (name === "sed") {
    const inplace = args.some((a) => a.text === "--in-place" || a.text.startsWith("--in-place=") || /^-[a-zA-Z]*i/.test(a.text) && !a.text.startsWith("--"))
    if (!inplace) return out
    let script = false
    const files: Word[] = []
    for (let k = 0; k < args.length; k++) {
      const t = args[k].text
      if (t === "-e" || t === "-f" || t === "--expression" || t === "--file") {
        script = true
        k++
      } else if (t.startsWith("--expression=") || t.startsWith("--file=")) script = true
      else if (/^-[a-zA-Z]*[ef]$/.test(t)) {
        script = true
        k++
      } else if (!t.startsWith("-")) files.push(args[k])
    }
    for (const f of script ? files : files.slice(1)) add(f)
    return out
  }
  if (name === "perl") {
    if (!perlInPlace(args)) return out
    const files: Word[] = []
    let script = false
    for (let k = 0; k < args.length; k++) {
      const t = args[k].text
      if (/^-[a-zA-Z0-9]*[eE]$/.test(t)) {
        script = true
        k++
      } else if (!t.startsWith("-")) files.push(args[k])
    }
    for (const f of script ? files : files.slice(1)) add(f)
    return out
  }
  if (name === "awk" || name === "gawk" || name === "mawk") {
    const k = args.findIndex((a) => a.text === "-iinplace" || a.text === "--include=inplace")
    const j = args.findIndex((a, n) => (a.text === "-i" || a.text === "--include") && args[n + 1]?.text === "inplace")
    const progInclude = args.some((a) => /@include\s+["']inplace["']/.test(a.text))
    if (k < 0 && j < 0 && !progInclude) return out
    const rest = args.filter((a, n) => !a.text.startsWith("-") && !(j >= 0 && n === j + 1))
    for (const f of rest.slice(1)) add(f)
    return out
  }
  return out
}

function scan(command: string, depth: number, sc: Scope): ShellTarget[] {
  const out: ShellTarget[] = []
  const { tokens, subs } = tokenize(stripHeredocs(command))
  let words: Word[] = []
  let inTest = false // inside [[ ... ]], where < and > compare strings
  const endCommand = () => {
    if (words.length) out.push(...commandTargets(words, depth, sc))
    words = []
  }
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]
    if (t.kind === "op") {
      if (inTest && (t.op === ";" || t.op === "|" || t.op === "&")) inTest = false
      if (!inTest) endCommand()
      continue
    }
    if (t.kind === "word") {
      if (t.word.text === "[[" && words.every((w) => KEYWORDS.has(w.text))) inTest = true
      else if (t.word.text === "]]") inTest = false
      words.push(t.word)
      continue
    }
    if (inTest) continue
    // redirection: the next word is its target
    const next = tokens[k + 1]
    const target = next?.kind === "word" ? expand(next.word, sc.vars, sc.home) : undefined
    if (target) k++
    if (!target) continue
    if (t.op === "<" || t.op === "<<" || t.op === "<<<" || t.op === "<&") continue
    if (t.op === ">&" && (/^\d+$/.test(target.text) || target.text === "-")) continue
    out.push(targetOf(target, sc))
  }
  endCommand()
  for (const sub of subs) {
    if (depth < MAX_DEPTH) out.push(...scan(sub, depth + 1, sc))
    else out.push(TOO_DEEP)
  }
  return out
}

// Every write target in a shell command. A target that cannot be resolved to a path
// is reported as unresolved, and counts as a write to a location that is not allowed.
export function shellTargets(command: string, home = homedir()): ShellTarget[] {
  try {
    return scan(command, 0, { vars: new Map(), home, cd: false }).filter(
      (t) => t.unresolved || (t.path !== "" && !NULL_TARGETS.has(t.path) && !t.path.startsWith("/dev/fd/")),
    )
  } catch {
    return [{ path: "(command could not be parsed)", unresolved: true }]
  }
}

// Literal, resolved write targets only.
export function shellWriteTargets(command: string, home = homedir()): string[] {
  return shellTargets(command, home)
    .filter((t) => !t.unresolved)
    .map((t) => t.path)
}

export function isShellWrite(command: string, isAllowed: (path: string) => boolean = () => false, home = homedir()) {
  return shellTargets(command, home).some((t) => t.unresolved || !isAllowed(t.path))
}

// ---- gate decision ----------------------------------------------------------

function commandFrom(input: unknown) {
  if (typeof input === "string") return input
  if (!input || typeof input !== "object") return
  const value = input as Record<string, unknown>
  for (const key of ["command", "cmd", "script"]) if (typeof value[key] === "string") return value[key] as string
}

function workdirFrom(input: unknown): string | undefined {
  if (!input || typeof input !== "object") return
  const v = input as Record<string, unknown>
  for (const key of ["workdir", "cwd"]) if (typeof v[key] === "string" && v[key]) return v[key] as string
}

// Real path of the nearest existing ancestor plus the rest, so a symlink cannot make an
// outside path look inside. undefined when a link exists but cannot be followed (dangling).
function realNearest(abs: string): string | undefined {
  let p = abs
  const tail: string[] = []
  for (;;) {
    try {
      return join(realpathSync(p), ...tail.reverse())
    } catch {}
    try {
      lstatSync(p)
      return undefined
    } catch {}
    const parent = dirname(p)
    if (parent === p) return abs
    tail.push(basename(p))
    p = parent
  }
}

function filePathsFrom(tool: string, input: unknown): string[] {
  if (!input || typeof input !== "object") return []
  const v = input as Record<string, unknown>
  const paths: string[] = []
  for (const key of ["filePath", "file_path", "path", "filename"]) if (typeof v[key] === "string" && v[key]) paths.push(v[key] as string)
  const patch = typeof v.patchText === "string" ? v.patchText : typeof v.patch === "string" ? v.patch : undefined
  if (patch) for (const m of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/gm)) paths.push(m[1])
  if (patch) for (const m of patch.matchAll(/^\*\*\* Move to:\s*(.+?)\s*$/gm)) paths.push(m[1])
  return paths
}

export function decideGate(args: {
  tool: string
  input: unknown
  isPrimary: boolean
  lookupFailed?: boolean
  offFile?: OffFile
  env?: Record<string, string | undefined>
  now: number
  writablePaths?: string[]
  cwd?: string
  home?: string
  getCwd?: () => string
  getHome?: () => string
}): { block: boolean; reason?: string } {
  const { tool, input, isPrimary, now } = args
  const env = args.env ?? {}
  // A subagent returns before anything else is computed: nothing below may throw for a child.
  if (!isPrimary) return { block: false }
  const isFileTool = FILE_TOOLS.has(tool)
  if (!isFileTool && !SHELL_TOOLS.has(tool)) return { block: false }
  if (env[ENV_SWITCH] === "off") return { block: false }
  const off = offSwitchState(args.offFile, now)
  if (off === "active") return { block: false }

  // A failing home or cwd lookup is not fatal: a relative target is then unresolved (blocked).
  let home = args.home
  if (home === undefined) {
    try {
      home = (args.getHome ?? homedir)()
    } catch {}
  }
  const homeText = home ?? "/.unknown-home"
  // Relative targets resolve against the tool call's own working directory when it has one.
  const workdir = workdirFrom(input)
  let base: string | undefined
  try {
    const dir = workdir ? (workdir === "~" || workdir.startsWith("~/") ? homeText + workdir.slice(1) : workdir) : "."
    base = resolve(args.cwd ?? (args.getCwd ?? process.cwd)(), dir)
  } catch {}
  const writable = (args.writablePaths ?? (home === undefined ? [tmpdir()] : defaultWritablePaths(home))).map((p) => {
    const abs = resolve(p)
    return realNearest(abs) ?? abs
  })
  const allowed = (path: string) => {
    if (!isAbsolute(path) && base === undefined) return false
    const abs = resolve(isAbsolute(path) ? path : join(base as string, path))
    const real = realNearest(abs)
    return real !== undefined && writable.some((dir) => real === dir || real.startsWith(dir + sep))
  }

  let target: string | undefined
  let unresolved: ShellTarget | undefined
  if (isFileTool) {
    const paths = filePathsFrom(tool, input)
    target = paths.length === 0 ? "(no readable target path)" : paths.find((p) => !allowed(p))
  } else {
    const command = commandFrom(input)
    if (command) {
      const hit = shellTargets(command, homeText).find((t) => t.unresolved || !allowed(t.path))
      target = hit?.path
      if (hit?.unresolved) unresolved = hit
    }
  }
  if (target === undefined) return { block: false }

  const lines = [
    isFileTool
      ? "Delegation gate: the primary session does not edit files. Hand this to a subagent (subagent tool, usually executor); the model router picks its model."
      : "Delegation gate: the primary session does not write files, including through the shell. Hand this to a subagent (subagent tool, usually executor); the model router picks its model.",
    `Blocked write target: ${target}`,
  ]
  if (unresolved?.cd) lines.push("A directory change (cd, pushd) comes before this relative target, so it cannot be resolved. Use an absolute path or delegate this to a subagent.")
  else if (unresolved) lines.push("This write target cannot be resolved to a path, so it is treated as outside the allowed locations. Use an absolute path or delegate this to a subagent.")
  if (args.lookupFailed) lines.push("The session type could not be determined (session lookup failed), so it is treated as the primary session.")
  if (off === "invalid") lines.push("The delegate-gate.off file is dated in the future (invalid) and is ignored; touch it again to renew.")
  if (off === "expired") lines.push("The delegate-gate.off escape hatch expired (older than 12 hours) and is ignored; touch it again to renew.")
  lines.push(`Off switch, only when the owner asks: touch ~/.config/opencode/${OFF_FILE} (valid 12 hours) or set ${ENV_SWITCH}=off.`)
  return { block: true, reason: lines.join("\n") }
}

// ---- plugin -----------------------------------------------------------------

const REMINDER =
  "Delegation mode: you are the coordinator. Plan, delegate all work (edits, builds, tests, searches, research) to subagents with a self-contained brief, review what they return, and report. File writes from this session are blocked. The model router picks each subagent's model."

export type GateDeps = { env?: Record<string, string | undefined>; offFile?: string; cwd?: () => string; home?: () => string }

// Factory so tests can inject the environment and the off-file path.
export function makeSetup(deps: GateDeps = {}) {
  return async (ctx: any) => {
  const env = () => deps.env ?? process.env
  const offPath = () => deps.offFile ?? offFilePath(OFF_FILE)
  // Only a child (subagent) answer is cached: a session never stops being a child, but a
  // "primary" answer is looked up again. Bounded, oldest dropped first.
  const children = new Set<string>()
  const primary = async (sessionID: string | undefined): Promise<{ isPrimary: boolean; lookupFailed: boolean }> => {
    if (!sessionID) return { isPrimary: true, lookupFailed: true }
    if (children.has(sessionID)) return { isPrimary: false, lookupFailed: false }
    try {
      const session = await ctx.session.get({ sessionID })
      if (!session) throw new Error("no session")
      const isPrimary = !(session.parentID ?? session.info?.parentID)
      if (!isPrimary) {
        if (children.size >= MAX_CACHED_SESSIONS) children.delete(children.values().next().value as string)
        children.add(sessionID)
      }
      return { isPrimary, lookupFailed: false }
    } catch {
      return { isPrimary: true, lookupFailed: true }
    }
  }

  await ctx.tool.hook("execute.before", async (event: { tool: string; input: unknown; sessionID?: string }) => {
    if (!FILE_TOOLS.has(event.tool) && !SHELL_TOOLS.has(event.tool)) return
    const { isPrimary, lookupFailed } = await primary(event.sessionID)
    const decision = decideGate({
      tool: event.tool,
      input: event.input,
      isPrimary,
      lookupFailed,
      offFile: readOffFile(offPath()),
      env: env(),
      now: Date.now(),
      getCwd: deps.cwd,
      getHome: deps.home,
    })
    if (decision.block) throw new Error(`[delegate-gate] ${decision.reason}`)
  })

  await ctx.session.hook("context", async (event: { sessionID?: string; system?: unknown[] }) => {
    if (!Array.isArray(event.system)) return
    const { isPrimary, lookupFailed } = await primary(event.sessionID)
    if (!isPrimary || lookupFailed) return
    if (env()[ENV_SWITCH] === "off" || offSwitchState(readOffFile(offPath()), Date.now()) === "active") return
    event.system.push({ type: "text", text: REMINDER })
  })
  }
}

export const setup = makeSetup()

export default { id: "dfwsc.delegate-gate", setup }
