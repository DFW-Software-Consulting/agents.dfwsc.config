// omp only: a subagent report that is too long and otherwise passes the hand-back check is saved to a private file,
// and a shortened copy that says so goes on instead. The copy is whole pieces of the original around one named gap:
// nothing in it is picked by what it says. Nothing here decides whether a report is acceptable: the caller asks
// handback-gate.sh first. Every failure returns undefined, so the report is sent back as it was before.
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmodSync, closeSync, constants, existsSync, fchmodSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"

// The length complaint of handback-gate.sh; the group is the limit it used.
export const LENGTH_COMPLAINT = /Your report is \d+ characters; the limit is (\d+) \(.*?give its path in the report\.\s*/s
// The words the script and the bridge put around its complaints.
const FRAME = /^(\[claude-hook-bridge\] handback-gate\.sh: )?Handback sent back \(attempt \d+ of \d+\)\. |Note: the acceptance-gate\.off escape hatch[^\n]*$/g
// True when the length is the only thing the script found wrong.
export const lengthOnly = (reason: string) => LENGTH_COMPLAINT.test(reason) && reason.replace(LENGTH_COMPLAINT, "").replace(FRAME, "").trim() === ""
// A limit no report reaches.
export const NO_LIMIT = "999999999999"
const ROOT_NAME = "dfwsc-handback"
const KEEP_MS = 14 * 86_400_000

// The start text is written for Claude Code, where a long report is always sent back.
export const ompLimitText = (text: string) =>
  text.replace("a longer one is sent back.", "a longer one that passes every other check is shortened for your caller and the full text saved to a file; otherwise it is sent back.")

// The evidence section starts at the Acceptance check (the script's own header rule) or the Context docs line,
// whichever comes first.
const EVIDENCE = /^[ \t]*(>[ \t]*)?([-*+][ \t]+|[0-9]+[.)][ \t]+)?((#+[ \t]*)?((\*\*|__)[ \t]*)?acceptance checks?([^a-z0-9]|$)|(\*\*|__)?context docs(\*\*|__)?[ \t]*(:|-|–|—))/i
const HEADING = /^\s{0,3}#{1,6}\s|^\s*(\*\*|__)[^*_]+(\*\*|__)\s*(:\s*)?$/
const FENCE = /^\s{0,3}(`{3,}|~{3,})/
const RANGE = 200 // lines per read, under the read gate's 300
const HEADINGS = 8
// omp 19.8.15 `read`: a line over 768 bytes is cut (`:raw:N-N` reads one uncut, up to 50 KB) and one call returns at
// most 50 KB. It calls a file binary, and shows none of it, on a NUL or bad UTF-8 in the first 8192 bytes
// (packages/utils/src/binary.ts).
const COLUMN_BYTES = 768
const READ_BYTES = 50 * 1024
const SNIFF_BYTES = 8192
// A report line that could be taken for the hook's own words.
const IMITATION = /\[\s*(gap added|shortened by (a |the )?hook)|read the left-out part with:/i

function readsAsBinary(data: Buffer): boolean {
  const head = data.subarray(0, SNIFF_BYTES)
  if (head.includes(0)) return true
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true })
    return false
  } catch {
    return true
  }
}

const size = (s: string) => {
  let n = 0
  for (const _ of s) n++
  return n
}

// The short copy of `text`, at most `limit` characters (code points, as the gate counts): a first line saying what
// was done, the start of the report up to a line boundary, one marker for the gap, and everything from the evidence
// section to the end, unchanged. Undefined when that does not fit or there is no evidence section.
export function shorten(text: string, path: string, limit: number): string | undefined {
  const lines = text.split("\n")
  const end = lines.findIndex((line) => EVIDENCE.test(line))
  if (end <= 0 || IMITATION.test(text)) return undefined
  const tail = lines.slice(end).join("\n")
  if (size(tail) >= limit) return undefined

  // Before the evidence section: which lines start inside a code block, and which are headings outside one.
  const fenced: boolean[] = []
  const headings: number[] = []
  let open = ""
  for (let i = 0; i <= end; i++) {
    fenced[i] = open !== ""
    const mark = FENCE.exec(lines[i])?.[1]
    if (mark && !open) open = mark
    else if (mark && mark[0] === open[0] && mark.length >= open.length && lines[i].trim() === mark) open = ""
    else if (!open && i < end && HEADING.test(lines[i])) headings.push(i)
  }
  const before = [0]
  const beforeBytes = [0]
  const long: number[] = []
  let unreadable = -1
  for (let i = 0; i < end; i++) {
    const width = Buffer.byteLength(lines[i])
    before.push(before[i] + size(lines[i]) + 1)
    beforeBytes.push(beforeBytes[i] + width + 1)
    if (width > COLUMN_BYTES) long.push(i)
    if (width > READ_BYTES) unreadable = i
  }
  const total = size(text)
  const bytes = Buffer.byteLength(text)

  // The copy with the first `head` lines kept; the gap is lines head+1 to end of the saved file.
  const render = (head: number) => {
    const from = head + 1
    const more = end - head > RANGE ? `, then go on from where each read stops, up to line ${end}` : ""
    const first = `[Shortened by a hook: this is not the whole report. The full report is ${total} characters, ${bytes} bytes, in ${path}. Read the left-out part with: read ${path}:${from}-${Math.min(end, head + RANGE)}${more}]`
    const table = head > 0 && lines[head - 1].trimStart().startsWith("|") && lines[head].trimStart().startsWith("|")
    const cut = (fenced[head] ? " The code block above is cut." : "") + (fenced[end] ? " The text below starts inside a code block." : "") + (table ? " The table above is cut." : "")
    const inGap = headings.filter((i) => i >= head)
    const named = inGap.slice(0, HEADINGS).map((i) => JSON.stringify([...lines[i].trim()].slice(0, 60).join("")))
    const list = inGap.length === 0 ? "none" : named.join("; ") + (inGap.length > HEADINGS ? ` and ${inGap.length - HEADINGS} more` : "")
    const wide = long.filter((i) => i >= head).map((i) => i + 1)
    let rest = ""
    if (wide.length > 0) {
      const which = wide.slice(0, HEADINGS).join(", ") + (wide.length > HEADINGS ? ` and ${wide.length - HEADINGS} more` : "")
      rest += ` read cuts lines over ${COLUMN_BYTES} bytes: ${wide.length} left-out lines are longer (lines ${which}). Read each whole with read ${path}:raw:${wide[0]}-${wide[0]}, one line at a time.`
    }
    if (unreadable >= head) rest += ` A line over 50KB cannot be read whole with read: have a subagent read it with bash.`
    if (end - head > RANGE || beforeBytes[end] - beforeBytes[head] > READ_BYTES) rest += ` One read does not return all of it: continue from where each read stops, up to line ${end}.`
    const marker = `[GAP added by the hook: lines ${from}-${end} of the full report (${end - head} lines, ${before[end] - before[head] - 1} characters) are left out here.${cut}${rest} Headings in the left-out part: ${list}. The left-out part was NOT checked for problems: read it before treating the work as done.]`
    return [first, ...lines.slice(0, head), marker, tail].join("\n")
  }
  const fits = (head: number) => size(render(head)) <= limit
  if (!fits(0)) return undefined
  // At least one line is left out, and no more lines are tried than their own length allows.
  let low = 0
  let high = end - 1
  while (before[high] > limit) high--
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (fits(mid)) low = mid
    else high = mid - 1
  }
  return render(low)
}

// The repo's secret patterns: the commit gate's list, the stack gate's credential check (`password=` and the like),
// and here a bearer token, a password in a URL and a JWT. Anything but a clean answer, including a list that cannot be loaded, means "do not write".
async function looksSecret(text: string, claudeDir: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    if (/\bBearer[ \t]+[A-Za-z0-9._~+\/=-]{16,}/i.test(text)) return true
    // Both start on a fixed mark and are bounded, so a long run of the same characters stays cheap.
    if (/:\/\/[^\s\/:@"']{0,256}:[^\s\/@"']{1,256}@/.test(text)) return true
    if (/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,4096}\.eyJ[A-Za-z0-9_-]{4,8192}\.[A-Za-z0-9_-]{4}/.test(text)) return true
    const claude = realpathSync(claudeDir)
    const gate = await import(pathToFileURL(resolve(claude, "../../.dfwsc/hooks/lib/gates/secrets.mjs")).href)
    if (gate.secretText(text, "report.md")) return true
    const code = "import sys; sys.path.insert(0, sys.argv[1]); from _secret_patterns import find_secrets; sys.exit(3 if find_secrets(sys.stdin.buffer.read().decode('utf-8')) else 0)"
    return spawnSync("python3", ["-I", "-B", "-c", code, join(claude, "local-hooks")], { input: text, env, timeout: 10_000, stdio: ["pipe", "ignore", "ignore"] }).status !== 0
  } catch {
    return true
  }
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

export type Report = { text: string; limit: number; sessionId: string; agentId: string; claudeDir: string; env: NodeJS.ProcessEnv }

// The path a saved report gets and the copy that names it, or undefined when there can be none. Writes no report.
async function plan(o: Report): Promise<{ root: string; folder: string; path: string; short: string } | undefined> {
  // A lone surrogate would not be written as it is.
  const data = Buffer.from(o.text)
  if (data.toString() !== o.text || readsAsBinary(data)) return undefined
  const root = reportRoot(o.env)
  const folder = join(root, `s-${safe(o.sessionId)}`)
  const path = join(folder, `report-${safe(o.agentId)}-${Date.now()}-${randomBytes(4).toString("hex")}.md`)
  const short = shorten(o.text, path, o.limit)
  if (short === undefined || (await looksSecret(o.text, o.claudeDir, o.env))) return undefined
  return { root, folder, path, short }
}

export async function canShorten(o: Report): Promise<boolean> {
  try {
    return (await plan(o)) !== undefined
  } catch {
    return false
  }
}

// Saves the full report and returns the copy to deliver in its place. Call it only to deliver that copy.
export async function saveAndShorten(o: Report): Promise<string | undefined> {
  try {
    const p = await plan(o)
    if (!p) return undefined
    privateDir(p.root)
    try {
      expire(p.root, Date.now())
    } catch {}
    privateDir(p.folder)
    const fd = openSync(p.path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      fchmodSync(fd, 0o600)
      writeFileSync(fd, o.text)
    } catch (error) {
      unlinkSync(p.path)
      throw error
    } finally {
      closeSync(fd)
    }
    return p.short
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
