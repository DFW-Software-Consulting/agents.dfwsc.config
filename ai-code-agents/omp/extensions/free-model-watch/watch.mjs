// Free-model watch for OpenCode Go: which models cost nothing, and on what terms. Plain Node, no dependencies.
// The public model list (no credential) says what is free; the Go docs page says what happens to your data.
// A zero price says nothing about data use, so every free model is classified:
//   no-training  the docs say prompts are not used to train, and the list does not contradict that
//   trains       a "contributor" model, or the docs say prompts are used to train or improve the model
//   unknown      anything missing, unclear or contradictory (never treated as no-training)
// State lives outside the repo, in one JSON file written atomically; a failed check keeps the last good state.

import { randomBytes } from "node:crypto"
import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const MODELS_URL = "https://opencode.ai/zen/go/v1/models"
export const DOCS_URL = "https://opencode.ai/docs/go/"
export const USER_AGENT = "omp-free-model-watch/1"
export const CHECK_EVERY_MS = 6 * 3600 * 1000
export const RETRY_AFTER_FAILURE_MS = 30 * 60 * 1000
export const CHECK_TIMEOUT_MS = 30 * 1000
export const LOCK_STALE_MS = 2 * 60 * 1000
const NEWS_KEEP = 50

export const defaultStateDir = (env = process.env) =>
  env.OMP_FREE_MODELS_STATE_DIR || join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "omp-free-models")
export const defaultConfigPath = (env = process.env) => env.OMP_FREE_MODELS_CONFIG || join(homedir(), ".omp", "agent", "config.yml")

// ---- file helpers ------------------------------------------------------------------------------------------
function writeAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, path)
}
const readJson = (path) => {
  try {
    const v = JSON.parse(readFileSync(path, "utf8"))
    return v && typeof v === "object" ? v : null
  } catch {
    return null
  }
}
// Fetched or saved text is data. A model id must be safe in a shell, in YAML and in a terminal: letters, digits,
// ".", "_" and "-", starting with a letter or digit. Every real id in the public list fits this.
export const validId = (id) => typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(id)
// Control characters (including ESC and BEL) never reach a terminal.
export const clean = (s, max = 300) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").slice(0, max)
const TERMS = new Set(["no-training", "trains", "unknown"])
const STATUSES = new Set(["ok", "gone", "not-free", "terms-changed"])
const KINDS = new Set(["new", "gone", "paid", "changed", "current"])
const termsOf = (t) => (TERMS.has(t) ? t : "unknown")

// Reads the state file and drops or cleans anything a hostile or damaged file could carry.
export function loadState(stateDir) {
  const raw = readJson(join(stateDir, "state.json"))
  if (!raw) return null
  const models = {}
  for (const [id, m] of Object.entries(raw.models && typeof raw.models === "object" ? raw.models : {})) {
    if (!validId(id)) continue
    models[id] = { name: clean(m?.name, 100), terms: termsOf(m?.terms) }
    if (Array.isArray(m?.efforts)) models[id].efforts = m.efforts.filter((e) => typeof e === "string" && /^[a-z]{1,10}$/.test(e)).slice(0, 10)
  }
  const num = (v) => (Number.isFinite(v) ? v : null)
  const news = (Array.isArray(raw.news) ? raw.news : [])
    .filter((n) => n && validId(n.id) && KINDS.has(n.kind) && Number.isFinite(n.seq))
    .map((n) => ({ seq: n.seq, at: num(n.at), kind: n.kind, id: n.id, name: n.name == null ? undefined : clean(n.name, 100), terms: n.terms == null ? undefined : termsOf(n.terms), from: n.from == null ? undefined : termsOf(n.from), to: n.to == null ? undefined : termsOf(n.to), status: STATUSES.has(n.status) ? n.status : undefined }))
  const current = raw.current && validId(raw.current.id) && STATUSES.has(raw.current.status) ? { id: raw.current.id, status: raw.current.status } : null
  return {
    version: 1, checkedAt: num(raw.checkedAt), lastAttemptAt: num(raw.lastAttemptAt), nextTryAfter: num(raw.nextTryAfter),
    lastFailure: raw.lastFailure ? { at: num(raw.lastFailure.at), message: clean(raw.lastFailure.message) } : null,
    models, news, newsSeq: Number.isFinite(raw.newsSeq) ? raw.newsSeq : 0, current,
  }
}
// Startup problems of the extension (a handler that threw, a check that crashed) are kept here, so `status` can show
// them while the session itself stays silent.
export function recordError(stateDir, where, e) {
  try {
    writeAtomic(join(stateDir, "extension-error.json"), JSON.stringify({ at: Date.now(), where: clean(where, 40), message: clean(e?.message ?? e) }))
  } catch {}
}
export const clearError = (stateDir) => {
  try {
    unlinkSync(join(stateDir, "extension-error.json"))
  } catch {}
}
export function loadError(stateDir) {
  const e = readJson(join(stateDir, "extension-error.json"))
  return e ? { at: Number.isFinite(e.at) ? e.at : null, where: clean(e.where, 40), message: clean(e.message) } : null
}
export const loadSeen = (stateDir) => {
  const s = readJson(join(stateDir, "seen.json"))
  return { seq: Number.isFinite(s?.seq) ? s.seq : 0 }
}
export const saveSeen = (stateDir, seq) => writeAtomic(join(stateDir, "seen.json"), JSON.stringify({ seq }))

// ---- parsing and classification ------------------------------------------------------------------------------
const norm = (s) => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ")
const stripTags = (h) => h.replace(/<[^>]*>/g, "").replace(/&amp;/g, "&").replace(/&#x27;|&#39;/g, "'").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim()

// The public list: every model with its type, name, price and the Go block's training flag.
export function parseModels(json) {
  const data = json?.data
  if (!Array.isArray(data)) throw new Error("model list has no data array")
  const out = data
    .filter((m) => m && validId(m.id))
    .map((m) => {
      const inP = m.cost?.text?.input?.price
      const outP = m.cost?.text?.output?.price
      return {
        id: m.id,
        name: typeof m.name === "string" ? clean(m.name, 100) : m.id,
        efforts: Array.isArray(m.capabilities?.reasoning?.effort) ? m.capabilities.reasoning.effort.filter((e) => typeof e === "string" && /^[a-z]{1,10}$/.test(e)).slice(0, 10) : [],
        type: m.type,
        free: m.type === "chat" && inP === 0 && outP === 0,
        training: typeof m.go?.training === "boolean" ? m.go.training : null,
      }
    })
  if (!out.some((m) => m.type === "chat")) throw new Error("model list has no chat models with a valid id")
  return out
}

// The privacy section's bullets, keyed by display name: <li><strong>Name:</strong> text</li>.
export function parseTerms(html) {
  const map = new Map()
  for (const m of String(html).matchAll(/<li>\s*<strong>([^<]{1,80}?):<\/strong>([\s\S]*?)<\/li>/g)) map.set(norm(stripTags(m[1])), stripTags(m[2]))
  if (map.size === 0) throw new Error("docs page has no per-model terms")
  return map
}

export function classify(m, terms) {
  if (/contributor/i.test(m.id)) return "trains"
  const text = terms.get(norm(m.name))
  if (!text) return "unknown"
  const t = text.toLowerCase()
  const negated = /no data training|not used to train[^.,]*/g
  const says = { no: negated.test(t), yes: /in exchange for permission|improve the model|to train models|to train the model/.test(t.replace(negated, " ")) }
  if (says.no && !says.yes && m.training !== true) return "no-training"
  if (says.yes && !says.no && m.training !== false) return "trains"
  return "unknown"
}

const fetchText = async (fetchImpl, url, signal) => {
  const r = await fetchImpl(url, { signal, redirect: "follow", headers: { "user-agent": USER_AGENT, accept: "application/json,text/html" } })
  if (!r.ok) throw new Error(`${url} answered ${r.status}`)
  return r.text()
}

// ---- config reading -------------------------------------------------------------------------------------------
// The first sub-small under the top-level modelRoles: block, as a bare model id when it is an opencode-go model.
export function currentSubSmall(configText) {
  const lines = String(configText).split("\n")
  let inRoles = false
  for (const line of lines) {
    if (/^modelRoles:\s*$/.test(line)) inRoles = true
    else if (/^\S/.test(line)) inRoles = false
    else if (inRoles) {
      const m = /^\s+sub-small:\s*opencode-go\/([^\s#:]+)/.exec(line)
      if (m) return m[1]
    }
  }
  return null
}
const readConfigCurrent = (configPath) => {
  try {
    return currentSubSmall(readFileSync(configPath, "utf8"))
  } catch {
    return null
  }
}

// ---- lock -------------------------------------------------------------------------------------------------------
const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e?.code === "EPERM"
  }
}
function acquireLock(stateDir, now, staleMs) {
  mkdirSync(stateDir, { recursive: true })
  const path = join(stateDir, "check.lock")
  const mine = JSON.stringify({ pid: process.pid, at: now, nonce: randomBytes(4).toString("hex") })
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, mine, { flag: "wx" })
      return { path, mine }
    } catch (e) {
      if (e?.code !== "EEXIST") throw e
    }
    let raw
    try {
      raw = readFileSync(path, "utf8")
    } catch {
      continue // released between our two calls: try again
    }
    let held
    try {
      held = JSON.parse(raw)
    } catch {}
    const stale = !held || !Number.isFinite(held.at) || now - held.at > staleMs || !alive(held.pid)
    if (!stale) return null
    // Recover: remove it only if it is still the same stale lock. A second recoverer in the tiny window
    // between this read and the unlink can still start a second check, which is harmless (idempotent, atomic write).
    try {
      if (readFileSync(path, "utf8") === raw) unlinkSync(path)
    } catch {}
  }
  return null
}
const releaseLock = (lock) => {
  try {
    if (readFileSync(lock.path, "utf8") === lock.mine) unlinkSync(lock.path)
  } catch {}
}

// ---- when to check ----------------------------------------------------------------------------------------------
export function shouldCheck(state, now) {
  if (!state) return true
  if (Number.isFinite(state.nextTryAfter) && state.nextTryAfter > now) return false
  return !Number.isFinite(state.checkedAt) || now - state.checkedAt > CHECK_EVERY_MS
}

// ---- the check ------------------------------------------------------------------------------------------------------
const emptyState = () => ({ version: 1, checkedAt: null, lastAttemptAt: null, nextTryAfter: null, lastFailure: null, models: {}, news: [], newsSeq: 0, current: null })

export async function runCheck({ stateDir, configPath, fetchImpl = globalThis.fetch, now = Date.now(), timeoutMs = CHECK_TIMEOUT_MS, lockStaleMs = LOCK_STALE_MS }) {
  const lock = acquireLock(stateDir, now, lockStaleMs)
  if (!lock) return { ok: true, skipped: "locked" }
  const controller = new AbortController()
  let timer
  try {
    const prev = loadState(stateDir)
    try {
      const timeout = new Promise((_res, rej) => {
        timer = setTimeout(() => {
          controller.abort()
          rej(new Error(`check timed out after ${Math.round(timeoutMs / 1000)}s`))
        }, timeoutMs)
      })
      const work = (async () => {
        const [listText, docsText] = await Promise.all([fetchText(fetchImpl, MODELS_URL, controller.signal), fetchText(fetchImpl, DOCS_URL, controller.signal)])
        const all = parseModels(JSON.parse(listText))
        return { all, terms: parseTerms(docsText) }
      })()
      work.catch(() => {})
      const { all, terms } = await Promise.race([work, timeout])
      const next = buildState(prev, all, terms, readConfigCurrent(configPath), now)
      writeAtomic(join(stateDir, "state.json"), JSON.stringify(next, null, 2) + "\n")
      return { ok: true, news: next.news.filter((n) => n.seq > (prev?.newsSeq ?? 0)), state: next }
    } catch (e) {
      const base = prev ?? emptyState()
      const message = clean(e?.message ?? e)
      const failed = { ...base, lastAttemptAt: now, nextTryAfter: now + RETRY_AFTER_FAILURE_MS, lastFailure: { at: now, message } }
      try {
        writeAtomic(join(stateDir, "state.json"), JSON.stringify(failed, null, 2) + "\n")
      } catch {}
      return { ok: false, error: message }
    }
  } finally {
    clearTimeout(timer)
    releaseLock(lock)
  }
}

function buildState(prev, all, terms, currentId, now) {
  const free = {}
  for (const m of all) if (m.free) free[m.id] = { name: m.name, terms: classify(m, terms), efforts: m.efforts }
  const byId = new Map(all.map((m) => [m.id, m]))
  let seq = prev?.newsSeq ?? 0
  const fresh = []
  const add = (item) => fresh.push({ seq: ++seq, at: now, ...item })

  if (prev) {
    for (const [id, m] of Object.entries(free)) {
      if (!prev.models?.[id]) add({ kind: "new", id, name: m.name, terms: m.terms })
      else if (prev.models[id].terms !== m.terms) add({ kind: "changed", id, from: prev.models[id].terms, to: m.terms })
    }
    for (const id of Object.keys(prev.models ?? {})) {
      if (free[id]) continue
      add(byId.has(id) ? { kind: "paid", id } : { kind: "gone", id })
    }
  }

  let current = null
  if (currentId) {
    let status = "ok"
    if (!byId.has(currentId)) status = "gone"
    else if (!free[currentId]) status = "not-free"
    else if (prev?.models?.[currentId] && prev.models[currentId].terms !== free[currentId].terms) status = "terms-changed"
    current = { id: currentId, status }
    const before = prev?.current
    if (status !== "ok" && status !== "terms-changed" && !(before && before.id === currentId && before.status === status)) add({ kind: "current", id: currentId, status })
  }

  return {
    version: 1, checkedAt: now, lastAttemptAt: now, nextTryAfter: null, lastFailure: null,
    models: free, news: [...(prev?.news ?? []), ...fresh].slice(-NEWS_KEEP), newsSeq: seq, current,
  }
}

// ---- the one-line notice ------------------------------------------------------------------------------------------------
// Only news a person would act on: the current model in trouble, a new no-training free model, a terms change that
// concerns the current model or makes a model no-training. New trains/unknown models stay in the state, silent.
export function noticeFor(state, seen, cli) {
  if (!state || !Array.isArray(state.news) || !(state.newsSeq > (seen?.seq ?? 0))) return null
  const unseen = state.news.filter((n) => n.seq > (seen?.seq ?? 0))
  const cur = state.current?.id
  const parts = []
  for (const n of unseen) {
    if (n.kind === "current") parts.push(`sub-small model ${n.id} is ${n.status === "gone" ? "gone from the list" : "no longer free"}`)
    else if (n.kind === "changed" && n.id === cur) parts.push(`sub-small model ${n.id} changed terms (${n.from} -> ${n.to})`)
  }
  const good = [...new Set(unseen.filter((n) => (n.kind === "new" && n.terms === "no-training") || (n.kind === "changed" && n.to === "no-training" && n.id !== cur)).map((n) => n.id))]
  if (good.length) {
    parts.push(`new no-training free model${good.length > 1 ? "s" : ""}: ${good.slice(0, 2).join(", ")}${good.length > 2 ? ` (+${good.length - 2})` : ""}; switch: ${cli} use opencode-go/${good[0]}`)
  }
  return parts.length ? clean(`Free OpenCode Go models: ${parts.join("; ")}`, 400) : null
}

// ---- use ------------------------------------------------------------------------------------------------------------------
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// Rewrites every sub-small role (top-level or in a preset) that currently points at an opencode-go model, and gives
// the new model the old one's fallback chain when the old one has a one-line chain. Everything else is left byte for byte.
// `efforts` are the thinking levels the new model supports; a `:level` suffix on the old value is kept only when
// the new model supports that level, otherwise it is dropped and a note says so.
export function rewriteConfig(text, newId, efforts = []) {
  if (!validId(newId)) throw new Error("invalid model id")
  const lines = text.split("\n")
  const changed = []
  const notes = []
  const chainFor = new Set()
  const indentOf = (l) => /^\s*/.exec(l)[0].length
  lines.forEach((line, i) => {
    const m = /^(\s+sub-small:\s*)opencode-go\/([^\s#:"']+)(:[a-z]+)?(.*)$/.exec(line)
    if (!m) return
    let j = i - 1
    while (j >= 0 && (lines[j].trim() === "" || lines[j].trim().startsWith("#") || indentOf(lines[j]) >= indentOf(line))) j--
    if (j < 0 || !/^\s*modelRoles:\s*$/.test(lines[j])) return
    if (m[2] === newId) return
    const level = m[3]?.slice(1)
    const keep = level && efforts.includes(level)
    if (level && !keep) notes.push(`dropped :${level} on line ${i + 1}: ${newId} does not list that level`)
    const suffix = keep ? m[3] : ""
    lines[i] = `${m[1]}opencode-go/${newId}${suffix}${m[4]}`
    changed.push({ line: i + 1, from: `opencode-go/${m[2]}${m[3] ?? ""}`, to: `opencode-go/${newId}${suffix}` })
    chainFor.add(m[2])
  })
  const hasKey = (id) => lines.some((l) => new RegExp(`^\\s+opencode-go/${esc(id)}:`).test(l))
  let chain = false
  for (const old of chainFor) {
    if (hasKey(newId)) {
      notes.push(`opencode-go/${newId} already has a fallback chain; left as is`)
      break
    }
    const at = lines.findIndex((l) => new RegExp(`^\\s+opencode-go/${esc(old)}:\\s*\\S`).test(l))
    if (at < 0) {
      notes.push(`no one-line fallback chain found for opencode-go/${old}; none copied`)
      continue
    }
    const fromKey = `opencode-go/${old}:`
    const toKey = `opencode-go/${newId}:`
    lines.splice(at + 1, 0, lines[at].replace(fromKey, () => toKey))
    chain = true
  }
  return { text: lines.join("\n"), changed, chain, notes }
}

export function useModel({ stateDir, configPath, model, now = Date.now(), allowTrains = false, allowUnknown = false, beforeWrite }) {
  const id = String(model ?? "").replace(/^opencode-go\//, "")
  if (!id) throw new Error("usage: use <model> [--allow-trains] [--allow-unknown]")
  if (!validId(id)) throw new Error("invalid model id: letters, digits, '.', '_' and '-' only")
  const state = loadState(stateDir)
  if (!state || state.checkedAt == null) throw new Error("no saved check yet; run the check first")
  const entry = state.models?.[id]
  if (!entry) throw new Error(`${id} is not a known free model in the saved list; run the check, or pick one it lists`)
  if (entry.terms === "trains" && !allowTrains) throw new Error(`Refusing ${id}: it trains on your prompts. Pass --allow-trains to use it anyway.`)
  if (entry.terms === "unknown" && !allowUnknown) throw new Error(`Refusing ${id}: its data terms are unknown. Pass --allow-unknown to use it anyway.`)

  const target = realpathSync(configPath)
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = readFileSync(target, "utf8")
    const out = rewriteConfig(before, id, entry.efforts ?? [])
    if (out.changed.length === 0) {
      if (out.text === before && !before.split("\n").some((l) => /^\s+sub-small:\s*opencode-go\//.test(l))) throw new Error("no sub-small role in the config points at an opencode-go model; nothing to switch")
      return { changed: [], backup: null, chain: false, notes: ["already using it"] }
    }
    const backup = join(stateDir, "backups", `config-${new Date(now).toISOString().replace(/[:.]/g, "-")}.yml`)
    mkdirSync(dirname(backup), { recursive: true })
    copyFileSync(target, backup)
    beforeWrite?.()
    if (readFileSync(target, "utf8") !== before) continue // edited since we read it: start over on the new content
    const mode = statSync(target).mode & 0o7777
    const tmp = `${target}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`
    writeFileSync(tmp, out.text)
    chmodSync(tmp, mode)
    renameSync(tmp, target)
    return { changed: out.changed, backup, chain: out.chain, notes: out.notes }
  }
  throw new Error("the config kept changing while switching; try again")
}

