// omp only: a subagent report that is too long and otherwise passes the hand-back check is saved to a private file,
// and a shortened copy that says so goes on instead. Nothing here decides whether a report is acceptable: the caller
// asks handback-gate.sh first. Every failure returns undefined, so the report is sent back as it was before.
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmodSync, closeSync, constants, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join } from "node:path"

// The length complaint of handback-gate.sh; the group is the limit it used.
export const LENGTH_COMPLAINT = /Your report is \d+ characters; the limit is (\d+) \(.*?give its path in the report\.\s*/s
// A limit no report reaches: the script then judges everything but the length.
export const NO_LIMIT = "999999999999"
const ROOT_NAME = "dfwsc-handback"
const KEEP_MS = 14 * 86_400_000

// The start text is written for Claude Code, where a long report is always sent back.
export const ompLimitText = (text: string) =>
  text.replace("a longer one is sent back.", "a longer one that passes every other check is shortened for your caller and the full text saved to a file; otherwise it is sent back.")

const ACCEPTANCE = /^[ \t]*(>[ \t]*)?([-*+][ \t]+|[0-9]+[.)][ \t]+)?(#+[ \t]*)?(\*\*|__)?[ \t]*acceptance checks?([^a-z0-9]|$)/i
const CONTEXT = /^\s*(>\s*)?([-*+]\s+|[0-9]+[.)]\s+)?(\*\*|__)?context docs(\*\*|__)?\s*(:|-|–|—)/i
const HEADING = /^\s*(#+\s|(\*\*|__)[^*_]*(\*\*|__)\s*:?\s*$)/
// A plain label or a bare "Open questions" line also heads a list, but does not end the Acceptance check.
const LABEL = /^\s*([A-Za-z][A-Za-z /-]{0,40}:\s*$|open\s+(questions?|items?|issues?)\s*:?\s*$)/i
const FLAGGED = /\bnot\s+(yet\s+)?(met|verified|checked|run|done)\b|\bunmet\b|\bpartially\s+met\b|\bunverified\b|\bblock(ed|er|ers|s)?\b|\bden(y|ied|ies|ial)\b|\bfail(ed|s|ure|ures|ing)?\b|\bopen\s+(questions?|items?|issues?)\b/i

// The lines a short copy must keep: the Acceptance check section, the Context docs line, every flagged line with its
// indented continuation, and the whole section under a flagged or open-questions header.
export function requiredLines(lines: string[]): Set<number> {
  const keep = new Set<number>()
  let section: "acceptance" | "flagged" | undefined
  let continuing = false
  lines.forEach((line, i) => {
    const context = CONTEXT.test(line)
    const flagged = FLAGGED.test(line)
    if (context) section = undefined
    else if (ACCEPTANCE.test(line)) section = "acceptance"
    else if (HEADING.test(line) || (section !== "acceptance" && LABEL.test(line))) section = flagged ? "flagged" : undefined
    continuing = flagged || (continuing && /^\s+\S/.test(line))
    if (context || continuing || (section && line.trim())) keep.add(i)
  })
  return keep
}

const size = (s: string) => {
  let n = 0
  for (const _ of s) n++
  return n
}

// The short copy of `text`, at most `limit` characters (code points, as the gate counts), or undefined when the
// lines that must be kept do not fit with the notices. Kept lines are verbatim.
export function shorten(text: string, path: string, limit: number): string | undefined {
  const lines = text.split("\n")
  const keep = requiredLines(lines)
  const first = `[Shortened by a hook: this is not the whole report. The full report is ${size(text)} characters, ${Buffer.byteLength(text)} bytes, in ${path}]`
  const last = `Caller: before relying on what is not shown, read that file in line ranges, for example read ${path}:1-200`
  // The first `head` lines, the first `cut` characters of the next one, and every required line.
  const render = (head: number, cut = 0) => {
    const out = [first]
    let next = 0
    for (let i = 0; i < lines.length; i++) {
      const whole = i < head || keep.has(i)
      if (!whole && !(i === head && cut > 0)) continue
      if (i !== next) out.push("[...]")
      out.push(whole ? lines[i] : [...lines[i]].slice(0, cut).join(""))
      next = whole ? i + 1 : -1
    }
    if (next !== lines.length) out.push("[...]")
    out.push(last)
    return out.join("\n")
  }
  const fits = (s: string) => size(s) <= limit
  if (!fits(render(0))) return undefined
  const most = (high: number, ok: (n: number) => boolean) => {
    let low = 0
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (ok(mid)) low = mid
      else high = mid - 1
    }
    return low
  }
  const head = most(lines.length, (n) => fits(render(n)))
  const cut = head < lines.length && !keep.has(head) ? most(size(lines[head]), (n) => fits(render(head, n))) : 0
  const short = render(head, cut)
  return fits(short) ? short : undefined
}

// The repo's secret patterns (the Claude hooks' list). Anything but a clean answer means "do not write".
function looksSecret(text: string, hooksDir: string, env: NodeJS.ProcessEnv): boolean {
  const code = "import sys; sys.path.insert(0, sys.argv[1]); from _secret_patterns import find_secrets; sys.exit(3 if find_secrets(sys.stdin.buffer.read().decode('utf-8')) else 0)"
  return spawnSync("python3", ["-I", "-B", "-c", code, hooksDir], { input: text, env, timeout: 10_000, stdio: ["pipe", "ignore", "ignore"] }).status !== 0
}

// A 0700 folder of ours; a link or anything else in its place is refused.
function privateDir(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  const info = lstatSync(path)
  if (!info.isDirectory() || info.uid !== process.getuid?.()) throw new Error("not a folder of ours")
  chmodSync(path, 0o700)
}

// The state folder's root for reports, outside any repository.
function reportRoot(env: NodeJS.ProcessEnv): string {
  let base = env.XDG_STATE_HOME ?? ""
  if (!isAbsolute(base)) {
    if (!env.HOME || !isAbsolute(env.HOME)) throw new Error("no home folder")
    base = join(env.HOME, ".local", "state")
  }
  mkdirSync(base, { recursive: true })
  base = realpathSync(base)
  for (let at = base; ; at = dirname(at)) {
    if (existsSync(join(at, ".git"))) throw new Error("the state folder is inside a repository")
    if (dirname(at) === at) return join(base, ROOT_NAME)
  }
}

// Removes only files and folders with the names this module makes, never through a link.
function expire(root: string, now: number): void {
  for (const folder of readdirSync(root)) {
    if (!/^s-[A-Za-z0-9_-]+$/.test(folder)) continue
    try {
      const dir = join(root, folder)
      const info = lstatSync(dir)
      if (!info.isDirectory()) continue
      for (const name of readdirSync(dir)) {
        if (!/^report-[A-Za-z0-9_-]+\.md$/.test(name)) continue
        const file = lstatSync(join(dir, name))
        if (file.isFile() && now - file.mtimeMs > KEEP_MS) unlinkSync(join(dir, name))
      }
      if (now - info.mtimeMs > KEEP_MS) rmdirSync(dir) // stays when not empty
    } catch {}
  }
}

const safe = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "unknown"

export function saveAndShorten(o: { text: string; limit: number; sessionId: string; agentId: string; hooksDir: string; env: NodeJS.ProcessEnv }): string | undefined {
  try {
    // A lone surrogate would not be written as it is.
    if (Buffer.from(o.text).toString() !== o.text || looksSecret(o.text, o.hooksDir, o.env)) return undefined
    const root = reportRoot(o.env)
    const folder = join(root, `s-${safe(o.sessionId)}`)
    const path = join(folder, `report-${safe(o.agentId)}-${Date.now()}-${randomBytes(4).toString("hex")}.md`)
    const short = shorten(o.text, path, o.limit) // before writing: a failure leaves no file
    if (short === undefined) return undefined
    privateDir(root)
    try {
      expire(root, Date.now())
    } catch {}
    privateDir(folder)
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      fchmodSync(fd, 0o600)
      writeFileSync(fd, o.text)
    } catch (error) {
      unlinkSync(path)
      throw error
    } finally {
      closeSync(fd)
    }
    return short
  } catch {
    return undefined
  }
}

// The one non-empty string a yield's `data` holds (plain, JSON-encoded or nested), and how to put another in its
// place without changing the shape. A report spread over several strings is not rewritten.
export function singleString(data: unknown): { replace: (s: string) => unknown } | undefined {
  let leaves = 0
  let put: ((s: string) => unknown) | undefined
  const walk = (value: unknown, set: (s: unknown) => unknown, depth: number): void => {
    if (typeof value === "string") {
      const t = value.trim()
      if (depth <= 4 && (t.startsWith("{") || t.startsWith("["))) {
        try {
          const parsed = JSON.parse(t)
          if (parsed !== null && typeof parsed === "object") return walk(parsed, (v) => set(JSON.stringify(v)), depth + 1)
        } catch {}
      }
      if (t) {
        leaves++
        put = set
      }
      return
    }
    if (depth > 4 || value === null || typeof value !== "object") return
    for (const [key, child] of Object.entries(value)) {
      const copy = (v: unknown) => (Array.isArray(value) ? value.map((x, i) => (String(i) === key ? v : x)) : { ...value, [key]: v })
      walk(child, (v) => set(copy(v)), depth + 1)
    }
  }
  walk(data, (v) => v, 0)
  const only = put
  return leaves === 1 && only ? { replace: (s) => only(s) } : undefined
}
