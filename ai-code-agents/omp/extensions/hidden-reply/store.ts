import { randomBytes } from "node:crypto"
import { constants } from "node:fs"
import { chmod, lstat, mkdir, open, readdir, rename } from "node:fs/promises"
import { join } from "node:path"

// A saved reply is `<session artifacts dir>/hidden-reply/<id>.md`. The folder is private (0700) and so are its files
// (0600); when that cannot be made true, nothing is written or shown. Ids are minted here, never by a model.
export const CAP = 1000
export const FOLDER = "hidden-reply"
export const MAX_BYTES = 1_048_576
// A session keeps at most this many drafts, and at most MAX_TOTAL_BYTES of them, so a looping drafter cannot fill the disk.
export const MAX_DRAFTS = 200
export const MAX_TOTAL_BYTES = 64 * MAX_BYTES
export const ID = /^[a-z0-9][a-z0-9-]{2,39}$/
export const NONE = "No saved reply in this session."
export const BAD_ID = "Invalid reply id: expected lowercase letters, digits and dashes, 3 to 40 characters."
export const NOT_SAVED_LATEST = "The latest reply draft was not saved, so there is nothing to expand. Use /expand <id> for an earlier saved reply."

export type Saved = { ok: true; id: string; text: string } | { ok: false; error: string }
export type Save = { ok: true; id: string } | { ok: false; error: string }
type Meta = { agent: string; at: number }

export function cpLength(text: string): number {
  let n = 0
  for (const _ of text) n++
  return n
}

// At most `cap` code points: a longer text keeps its first cap-1 code points and ends with an ellipsis. The UTF-16
// length bounds the code-point length from above, so short texts skip the scan.
export function capText(text: string, cap = CAP): string {
  if (text.length <= cap) return text
  let n = 0
  let cut = 0
  for (const ch of text) {
    if (n === cap) return `${text.slice(0, cut)}\u2026`
    if (++n < cap) cut += ch.length
  }
  return text
}

const uid = (): number | undefined => (typeof process.getuid === "function" ? process.getuid() : undefined)
const ours = (st: { uid: number }) => uid() === undefined || st.uid === uid()
const privateMode = (st: { mode: number }) => (st.mode & 0o077) === 0

// The reply folder of one session. With `create` it is made (and a loose mode of a folder we own is tightened);
// without, a missing folder is simply "nothing saved". A symlink, a folder owned by someone else, or one that stays
// readable by group or others is refused, so a link or a shared folder can never lead anywhere or leak a draft.
async function folderOf(artifactsDir: string | null | undefined, create: boolean): Promise<string | undefined> {
  if (!artifactsDir) return undefined
  const folder = join(artifactsDir, FOLDER)
  if (create) await mkdir(folder, { recursive: true, mode: 0o700 })
  let st = await lstat(folder).catch(() => undefined)
  if (!st || !st.isDirectory() || !ours(st)) return undefined
  if (!privateMode(st)) {
    if (!create) return undefined
    await chmod(folder, 0o700)
    st = await lstat(folder)
    if (!st.isDirectory() || !privateMode(st)) return undefined
  }
  return folder
}

// O_NOFOLLOW where the platform has it (0, i.e. no flag, where it does not). Either way the opened handle is checked
// with fstat (regular file, ours, private) and must be the very file lstat saw, so a link or a swap cannot redirect a read.
const NOFOLLOW: number = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0
type Read = { ok: true; text: string; size: number } | { ok: false; reason: "missing" | "big" }
async function readPrivate(path: string, max: number): Promise<Read> {
  const missing: Read = { ok: false, reason: "missing" }
  try {
    const before = await lstat(path)
    if (!before.isFile() || !ours(before) || !privateMode(before)) return missing
    const handle = await open(path, constants.O_RDONLY | NOFOLLOW)
    try {
      const st = await handle.stat()
      if (!st.isFile() || !ours(st) || !privateMode(st) || st.ino !== before.ino || st.dev !== before.dev) return missing
      if (st.size > max) return { ok: false, reason: "big" }
      return { ok: true, text: await handle.readFile("utf8"), size: st.size }
    } finally { await handle.close() }
  } catch { return missing }
}

const metaOf = async (folder: string, id: string): Promise<Meta | undefined> => {
  try {
    const read = await readPrivate(join(folder, `${id}.json`), 4096)
    if (!read.ok) return undefined
    const m = JSON.parse(read.text)
    return typeof m?.agent === "string" && Number.isFinite(m.at) ? { agent: m.agent, at: m.at } : undefined
  } catch { return undefined }
}

async function writePrivate(path: string, data: string, exclusive: boolean): Promise<void> {
  const handle = await open(path, exclusive ? "wx" : "w", 0o600)
  try {
    const st = await handle.stat()
    if (!st.isFile() || !ours(st)) throw new Error("not a private file")
    if (!privateMode(st)) await handle.chmod(0o600)
    if (!privateMode(await handle.stat())) throw new Error("file stays readable by others")
    await handle.writeFile(data, "utf8")
    await handle.sync()
  } finally { await handle.close() }
}

// `latest` records the outcome of the newest draft attempt of the session: an id, or "-" when that attempt failed. A
// bare `expand` follows it, so a failed attempt never falls back to an older draft the user did not just ask for.
async function setLatest(folder: string, id: string | null): Promise<void> {
  const tmp = join(folder, `.latest-${randomBytes(4).toString("hex")}`)
  await writePrivate(tmp, id ?? "-", true)
  await rename(tmp, join(folder, "latest"))
}

export async function noteFailure(artifactsDir: string | null | undefined): Promise<void> {
  try {
    const folder = await folderOf(artifactsDir, false)
    if (folder) await setLatest(folder, null)
  } catch { /* the failed attempt is already reported to the caller */ }
}

// Saves one draft for the subagent `agent` under a fresh host-chosen id. Refuses (and invalidates the latest
// pointer) when the text is empty or over MAX_BYTES, or the folder or file cannot be made private.
export async function saveDraft(artifactsDir: string | null | undefined, agent: string, text: string): Promise<Save> {
  const fail = async (error: string): Promise<Save> => { await noteFailure(artifactsDir); return { ok: false, error } }
  if (text.trim() === "") return fail("The draft is empty; nothing was saved.")
  const bytes = Buffer.byteLength(text)
  if (bytes > MAX_BYTES) return fail(`The draft is ${bytes} bytes; the limit is ${MAX_BYTES}. Shorten it and save again.`)
  try {
    const folder = await folderOf(artifactsDir, true)
    if (!folder) return fail("The session has no private storage for a reply; nothing was saved.")
    let drafts = 0
    let total = 0
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.md$/.test(entry.name)) continue
      drafts++
      total += (await lstat(join(folder, entry.name))).size
    }
    if (drafts >= MAX_DRAFTS || total + bytes > MAX_TOTAL_BYTES) return fail(`This session already holds ${drafts} saved drafts (${total} bytes); the limit is ${MAX_DRAFTS} drafts and ${MAX_TOTAL_BYTES} bytes. Nothing was saved.`)
    for (let attempt = 0; attempt < 5; attempt++) {
      const id = `hr-${randomBytes(6).toString("hex")}`
      try { await writePrivate(join(folder, `${id}.md`), text, true) } catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") continue; throw e }
      await writePrivate(join(folder, `${id}.json`), JSON.stringify({ agent, at: Date.now() } satisfies Meta), true)
      await setLatest(folder, id)
      return { ok: true, id }
    }
    return fail("Could not pick an unused reply id; nothing was saved.")
  } catch (e) {
    const err = e as NodeJS.ErrnoException
    return fail(`The draft could not be saved privately (${err.code ?? err.message ?? "error"}).`)
  }
}

// The newest draft the subagent `agent` saved, or undefined.
export async function findSave(artifactsDir: string | null | undefined, agent: string): Promise<string | undefined> {
  try {
    const folder = await folderOf(artifactsDir, false)
    if (!folder) return undefined
    let best: { id: string; at: number } | undefined
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const m = /^(.+)\.json$/.exec(entry.name)
      if (!m || !entry.isFile() || !ID.test(m[1])) continue
      const meta = await metaOf(folder, m[1])
      if (meta?.agent !== agent || !(await isSaved(artifactsDir, m[1]))) continue
      if (!best || meta.at > best.at || (meta.at === best.at && m[1] > best.id)) best = { id: m[1], at: meta.at }
    }
    return best?.id
  } catch { return undefined }
}

// Records the outcome of a delegated draft: the id when it was saved and handed back, null when it was not.
export async function setOutcome(artifactsDir: string | null | undefined, id: string | null): Promise<void> {
  try {
    const folder = await folderOf(artifactsDir, id !== null)
    if (folder) await setLatest(folder, id)
  } catch { /* a missing pointer only falls back to the newest saved draft */ }
}

export async function isSaved(artifactsDir: string | null | undefined, id: string): Promise<boolean> {
  if (!ID.test(id)) return false
  try {
    const folder = await folderOf(artifactsDir, false)
    if (!folder) return false
    const read = await readPrivate(join(folder, `${id}.md`), MAX_BYTES)
    return read.ok && read.size > 0
  } catch { return false }
}

async function newest(folder: string): Promise<string | undefined> {
  let best: { id: string; mtime: number } | undefined
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const m = /^(.+)\.md$/.exec(entry.name)
    if (!m || !entry.isFile() || !ID.test(m[1])) continue
    const { mtimeMs } = await lstat(join(folder, entry.name))
    if (!best || mtimeMs > best.mtime || (mtimeMs === best.mtime && m[1] > best.id)) best = { id: m[1], mtime: mtimeMs }
  }
  return best?.id
}

// `id` when given, else the outcome of the newest draft attempt (its pointer), else the newest saved draft by
// modification time. Reads only this session's private folder, follows no symlink, shows at most MAX_BYTES.
export async function readSaved(artifactsDir: string | null | undefined, id?: string): Promise<Saved> {
  if (id !== undefined && !ID.test(id)) return { ok: false, error: BAD_ID }
  let folder: string | undefined
  try { folder = await folderOf(artifactsDir, false) } catch { folder = undefined }
  if (!folder) return { ok: false, error: NONE }
  let chosen = id
  if (!chosen) {
    const latest = await readPrivate(join(folder, "latest"), 256)
    const pointer = latest.ok ? latest.text.trim() : undefined
    if (pointer === "-") return { ok: false, error: NOT_SAVED_LATEST }
    if (pointer !== undefined && ID.test(pointer)) chosen = pointer
    else {
      try { chosen = await newest(folder) } catch { return { ok: false, error: NONE } }
    }
  }
  if (!chosen) return { ok: false, error: NONE }
  const missing: Saved = { ok: false, error: id ? `No saved reply ${id} in this session.` : NONE }
  const read = await readPrivate(join(folder, `${chosen}.md`), MAX_BYTES)
  if (!read.ok) return read.reason === "big" ? { ok: false, error: `Saved reply ${chosen} is over ${MAX_BYTES} bytes and is not shown here.` } : missing
  if (read.text.trim() === "") return { ok: false, error: `Saved reply ${chosen} is empty.` }
  return { ok: true, id: chosen, text: read.text }
}
