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
const EVER_FREE_KEEP = 500
export const MISSING_CHECKS = 2
// Two checks closer than this count as one for the missing count (a person forcing `check` twice must not fake the second).
export const MISSING_GAP_MS = 60 * 60 * 1000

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
    if (typeof m?.tools === "boolean") models[id].tools = m.tools
    if (typeof m?.deprecated === "boolean") models[id].deprecated = m.deprecated
    if (Array.isArray(m?.efforts)) models[id].efforts = m.efforts.filter((e) => typeof e === "string" && /^[a-z]{1,10}$/.test(e)).slice(0, 10)
  }
  const num = (v) => (Number.isFinite(v) ? v : null)
  const news = (Array.isArray(raw.news) ? raw.news : [])
    .filter((n) => n && validId(n.id) && KINDS.has(n.kind) && Number.isFinite(n.seq))
    .map((n) => ({ seq: n.seq, at: num(n.at), kind: n.kind, id: n.id, name: n.name == null ? undefined : clean(n.name, 100), terms: n.terms == null ? undefined : termsOf(n.terms), from: n.from == null ? undefined : termsOf(n.from), to: n.to == null ? undefined : termsOf(n.to), status: STATUSES.has(n.status) ? n.status : undefined }))
  const everFree = (Array.isArray(raw.everFree) ? raw.everFree : []).filter(validId).slice(-EVER_FREE_KEEP)
  const missing = {}
  for (const [id, n] of Object.entries(raw.missing && typeof raw.missing === "object" ? raw.missing : {})) if (validId(id) && Number.isInteger(n) && n > 0) missing[id] = Math.min(n, 1000)
  const countedAt = num(raw.countedAt)
  const current = raw.current && validId(raw.current.id) && STATUSES.has(raw.current.status) ? { id: raw.current.id, status: raw.current.status } : null
  const explicitSelections = {}
  for (const [id, selection] of Object.entries(raw.explicitSelections && typeof raw.explicitSelections === "object" ? raw.explicitSelections : {}))
    if (validId(id) && TERMS.has(selection?.terms)) explicitSelections[id] = { terms: selection.terms }
  return {
    version: 1, checkedAt: num(raw.checkedAt), checkNonce: typeof raw.checkNonce === "string" ? raw.checkNonce : null, lastAttemptAt: num(raw.lastAttemptAt), nextTryAfter: num(raw.nextTryAfter),
    lastFailure: raw.lastFailure ? { at: num(raw.lastFailure.at), message: clean(raw.lastFailure.message) } : null,
    models, news, newsSeq: Number.isFinite(raw.newsSeq) ? raw.newsSeq : 0, current, everFree, missing, countedAt, explicitSelections,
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
        tools: m.capabilities?.tools?.supported === true,
        deprecated: m.deprecated === true || m.status === "deprecated",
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
      const m = /^\s+sub-small:\s*["']?opencode-go\/([^\s#:"']+)["']?/.exec(line)
      if (m) return m[1]
    }
  }
  return null
}
// The bare opencode-go model id (no :level suffix) a role has under the top-level modelRoles: block, else null.
export function currentRoleModel(configText, role) {
  let inRoles = false
  for (const line of String(configText).split("\n")) {
    if (/^modelRoles:\s*$/.test(line)) inRoles = true
    else if (/^\S/.test(line)) inRoles = false
    else if (inRoles) {
      const m = new RegExp(`^\\s+${esc(role)}:\\s*opencode-go/([^\\s#:]+)`).exec(line)
      if (m) return m[1]
    }
  }
  return null
}
// The preset a `modelRoles:` line (at index j) sits in: null for the top-level block, else the key just above it.
function presetOf(lines, j) {
  const ind = /^\s*/.exec(lines[j])[0].length
  if (ind === 0) return null
  for (let k = j - 1; k >= 0; k--) {
    const t = lines[k].trim()
    if (t === "" || t.startsWith("#")) continue
    if (/^\s*/.exec(lines[k])[0].length < ind) return /^\s*([^:\s]+):/.exec(lines[k])?.[1] ?? null
  }
  return null
}
// The paid fallback `attachWhenFree` may replace, and only as the top-level sub-small (an effort suffix is allowed).
export const PAID_FALLBACK = "anthropic/claude-haiku-5-5"
const PAID_SUB_SMALL = new RegExp(`^(\\s+sub-small:\\s*)${PAID_FALLBACK}(:[a-z]+)?(\\s*|\\s+#.*)$`)
// Index of that line in the top-level modelRoles: block, else -1.
const paidSubSmallLine = (lines) => {
  let inRoles = false
  return lines.findIndex((line) => {
    if (/^modelRoles:\s*$/.test(line)) inRoles = true
    else if (/^\S/.test(line)) inRoles = false
    else return inRoles && PAID_SUB_SMALL.test(line)
    return false
  })
}
export const hasPaidSubSmall = (text) => paidSubSmallLine(String(text).split("\n")) >= 0
// Every sub-small / default line under a modelRoles: block (top level or preset) that holds an opencode-go model.
export function roleHoldings(text) {
  const lines = String(text).split("\n")
  const out = []
  lines.forEach((line, i) => {
    const m = /^(\s+)(sub-small|default):\s*opencode-go\/([^\s#:"']+)/.exec(line)
    if (!m) return
    let j = i - 1
    while (j >= 0 && (lines[j].trim() === "" || lines[j].trim().startsWith("#") || /^\s*/.exec(lines[j])[0].length >= m[1].length)) j--
    if (j < 0 || !/^\s*modelRoles:\s*$/.test(lines[j])) return
    out.push({ line: i + 1, role: m[2], id: m[3], preset: presetOf(lines, j) })
  })
  return out
}
// Every opencode-go model held by sub-small or default, top level or in a preset (what the auto switch may move).
const readConfigRoleIds = (configPath) => {
  try {
    return [...new Set(roleHoldings(readFileSync(configPath, "utf8")).map((h) => h.id))]
  } catch {
    return []
  }
}
// Evidence a model was once free: its id ends in -free, or the saved state recorded it as free earlier.
export const wasFree = (state, id) => /-free$/.test(id) || (state?.everFree ?? []).includes(id) || Boolean(state?.models?.[id])

function rememberExplicitSelection(stateDir, id, terms, lockHeld = false) {
  const lock = lockHeld ? null : acquireLock(stateDir, Date.now(), LOCK_STALE_MS, "check.lock")
  if (!lockHeld && !lock) throw new Error("a free-model check is in progress; try again")
  try {
    const path = join(stateDir, "state.json")
    const raw = readJson(path)
    if (!raw || typeof raw !== "object") throw new Error("saved state disappeared; try again")
    const explicitSelections = raw.explicitSelections && typeof raw.explicitSelections === "object" ? raw.explicitSelections : {}
    writeAtomic(path, JSON.stringify({ ...raw, explicitSelections: { ...explicitSelections, [id]: { terms } } }, null, 2) + "\n")
  } finally {
    if (lock) releaseLock(lock)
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
function acquireLock(stateDir, now, staleMs, name = "check.lock", reportBusy = false) {
  mkdirSync(stateDir, { recursive: true })
  const path = join(stateDir, name)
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
    if (!stale) return reportBusy ? { busy: true, nonce: held.nonce, path } : null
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

export async function waitForLockRelease(stateDir, name = "switch.lock", timeoutMs = CHECK_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try { readFileSync(join(stateDir, name), "utf8") } catch { return true }
    await new Promise((resolve) => setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now()))))
  }
  return false
}

export async function waitForFreshCheck(stateDir, lockNonce, timeoutMs = CHECK_TIMEOUT_MS) {
  if (typeof lockNonce !== "string" || !lockNonce) return null
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let lock
    try { lock = JSON.parse(readFileSync(join(stateDir, "check.lock"), "utf8")) } catch {}
    if (!lock || (lockNonce && lock.nonce !== lockNonce)) {
      const state = loadState(stateDir)
      if (state?.checkNonce === lockNonce && !state.lastFailure)
        return state
      if (!lock) return null
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(50, Math.max(1, deadline - Date.now()))))
  }
  return null
}

// ---- when to check ----------------------------------------------------------------------------------------------
export function shouldCheck(state, now) {
  if (!state) return true
  if (Number.isFinite(state.nextTryAfter) && state.nextTryAfter > now) return false
  return !Number.isFinite(state.checkedAt) || now - state.checkedAt > CHECK_EVERY_MS
}

// ---- the check ------------------------------------------------------------------------------------------------------
const emptyState = () => ({ version: 1, checkedAt: null, lastAttemptAt: null, nextTryAfter: null, lastFailure: null, models: {}, news: [], newsSeq: 0, current: null, everFree: [], missing: {}, countedAt: null })

export async function runCheck({ stateDir, configPath, fetchImpl = globalThis.fetch, now = Date.now(), timeoutMs = CHECK_TIMEOUT_MS, lockStaleMs = LOCK_STALE_MS }) {
  const lock = acquireLock(stateDir, now, lockStaleMs, "check.lock", true)
  if (!lock || lock.busy) return { ok: true, skipped: "locked", lockNonce: lock?.nonce }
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
      const next = buildState(prev, all, terms, readConfigRoleIds(configPath), now, JSON.parse(lock.mine).nonce)
      try {
        syncFreeRoutes(configPath, prev, next, stateDir)
      } catch {
        // A concurrent config edit or local write failure must not turn a successful catalog into a failed check.
      }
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

function syncFreeRoutes(configPath, prev, next, stateDir) {
  const lock = acquireLock(stateDir, Date.now(), LOCK_STALE_MS, "switch.lock")
  if (!lock) return false
  try {
    return syncFreeRoutesLocked(configPath, prev, next)
  } finally {
    releaseLock(lock)
  }
}

function syncFreeRoutesLocked(configPath, prev, next) {
  let target
  try {
    target = realpathSync(configPath)
  } catch {
    return
  }
  const before = readFileSync(target, "utf8")
  if (!autoSwitchEnabled(before) || !/^\s*task:\s*$/m.test(before)) return false

  const allowTrains = freeModelWatchSettings(before).allowTrains
  // A legacy or damaged cache has no trustworthy capability metadata. Do not rewrite a last-good config
  // from an incomplete cache; only a successful catalog refresh can establish these fields.
  if (Object.values(next.models ?? {}).some((model) => typeof model?.tools !== "boolean" || typeof model?.deprecated !== "boolean")) return false
  // Only the active top-level modelRoles.sub-small controls the managed route. Preset roles are inactive here.
  const activeSmall = currentSubSmall(before)
  if (!activeSmall) return false
  const eligible = Object.entries(next.models ?? {})
    .filter(([id, model]) => validId(id) && isEligibleFree(model, allowTrains))
    .map(([id]) => id)
    .sort()
  const previous = new Set([
    ...Object.keys(prev?.models ?? {}).filter(validId),
    ...Object.keys(prev?.missing ?? {}).filter(validId),
  ])
  const holdings = roleHoldings(before).map((holding) => holding.id)
    .filter((id) => validId(id) && (eligible.includes(id) || wasFree(prev, id)))
  const routeIds = [...new Set([...holdings, ...eligible])]
  if (!routeIds.length) return false

  const lines = before.split("\n")
  const chainStart = lines.findIndex((line) => /^\s*fallbackChains:\s*$/.test(line))
  if (chainStart < 0) return
  const blockIndent = /^\s*/.exec(lines[chainStart])[0].length
  const entryIndent = " ".repeat(blockIndent + 2)
  const keyRe = new RegExp(`^${entryIndent}opencode-go/([A-Za-z0-9][A-Za-z0-9._-]{0,80}):\\s*\\[.*\\]\\s*$`)
  const entries = new Map()
  for (let i = chainStart + 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() && /^\s*/.exec(line)[0].length <= blockIndent) break
    const match = keyRe.exec(line)
    if (match) entries.set(match[1], i)
  }

  const stale = new Set([...new Set([...previous, ...entries.keys()])].filter((id) =>
    !eligible.includes(id) && !holdings.includes(id) &&
    (wasFree(prev, id) || prev?.models?.[id]?.terms === "no-training" || (allowTrains && prev?.models?.[id]?.terms === "trains"))))
  const generated = new Map()
  const ordered = [...new Set([
    ...holdings.filter((id) => eligible.includes(id)),
    ...eligible,
  ])]
  for (const primary of routeIds) {
    const start = ordered.indexOf(primary)
    const rest = start >= 0 ? ordered.slice(start + 1) : ordered
    const targets = [...rest.map((id) => `opencode-go/${id}`), "anthropic/claude-haiku-5-5"]
    generated.set(primary, `${entryIndent}opencode-go/${primary}: [ ${targets.join(", ")} ]`)
  }
  for (const id of stale) {
    const index = entries.get(id)
    if (index !== undefined) {
      lines.splice(index, 1)
      for (const [key, value] of entries) if (value > index) entries.set(key, value - 1)
      entries.delete(id)
    }
  }
  for (const [id, line] of generated) {
    const index = entries.get(id)
    if (index !== undefined) lines[index] = line
    else {
      let at = chainStart + 1
      while (at < lines.length) {
        const candidate = lines[at]
        if (candidate.trim() && /^\s*/.exec(candidate)[0].length <= blockIndent) break
        if (candidate.trim() && !keyRe.test(candidate)) break
        at++
      }
      lines.splice(at, 0, line)
      for (const [key, value] of entries) if (value >= at) entries.set(key, value + 1)
      entries.set(id, at)
    }
  }

  // Manage overrides only for the active top-level sub-small: keep @sub-small first while it is eligible, or drop it
  // when a formerly free model is gone. A paid or never-free Go choice is deliberate, so its overrides stay byte-identical.
  // Keep a deliberately selected model that is still present, tool-capable and non-deprecated even when its terms
  // require the CLI opt-in. This is explicit CLI evidence bound to the acknowledged terms, not blanket eligibility.
  const activeEntry = next.models?.[activeSmall]
  const preservedActive = retainsExplicitCurrent(prev, activeSmall, activeEntry)
  const manageOverrides = eligible.includes(activeSmall) || preservedActive || wasFree(prev, activeSmall)
  const overrideStart = lines.findIndex((line) => /^\s*agentModelOverrides:\s*$/.test(line))
  if (overrideStart >= 0 && manageOverrides) {
    const primary = eligible.includes(activeSmall) || preservedActive ? activeSmall : undefined
    const orderedCandidates = [...new Set([
      ...(primary ? [primary] : []),
      ...eligible,
    ])]
    const alternatives = (primary ? orderedCandidates.slice(1) : orderedCandidates)
      .map((id) => `opencode-go/${id}`)
    const selectors = [...(primary ? ["@sub-small"] : []), ...alternatives, "@claude-small"].join(", ")
    const names = ["scout", "sonic", "Explore", "check", "codebase-locator"]
    const indent = /^\s*/.exec(lines[overrideStart])[0].length + 2
    const seen = new Set()
    let end = overrideStart + 1
    while (end < lines.length && (!lines[end].trim() || /^\s*/.exec(lines[end])[0].length > indent - 2)) {
      const match = new RegExp(`^(\\s+)(${names.map(esc).join("|")}):\\s*(.*)$`).exec(lines[end])
      if (match) {
        const raw = match[3].replace(/^["']|["']$/g, "")
        const custom = raw.split(",").map((entry) => entry.trim()).some((entry) =>
          !["@sub-small", "@claude-small"].includes(entry) &&
          !(entry.startsWith("opencode-go/") && validId(entry.slice("opencode-go/".length)) &&
            (eligible.includes(entry.slice("opencode-go/".length)) || previous.has(entry.slice("opencode-go/".length)))))
        if (!custom) lines[end] = `${match[1]}${match[2]}: "${selectors}"`
        seen.add(match[2])
      }
      end++
    }
    const missing = names.filter((name) => !seen.has(name))
    if (missing.length) lines.splice(end, 0, ...missing.map((name) => `${" ".repeat(indent)}${name}: "${selectors}"`))
  }

  const after = lines.join("\n")
  if (after === before) return false
  if (readFileSync(target, "utf8") !== before) return false
  const mode = statSync(target).mode & 0o7777
  const tmp = `${target}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`
  writeFileSync(tmp, after)
  chmodSync(tmp, mode)
  renameSync(tmp, target)
  return true
}

export function syncCachedRoutes({ stateDir = defaultStateDir(), configPath = defaultConfigPath() } = {}) {
  const state = loadState(stateDir)
  if (!state || state.checkedAt == null) return { changed: false, reason: "no saved check yet" }
  let target
  try {
    target = realpathSync(configPath)
  } catch {
    return { changed: false, reason: "config is unavailable" }
  }
  const changed = syncFreeRoutes(configPath, state, state, stateDir) === true
  return { changed, reason: changed ? undefined : "already synchronized" }
}

function buildState(prev, all, terms, roleIds, now, checkNonce = null) {
  const currentId = roleIds[0] ?? null
  const free = {}
  for (const m of all) if (m.free) free[m.id] = {
    name: m.name, terms: classify(m, terms), efforts: m.efforts, tools: m.tools, deprecated: m.deprecated,
  }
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

  // Evidence for the auto switch: every id seen free, and for each one that is (or a -free role id that is) missing from this
  // successful list, how many checks in a row it has been missing. Reappearing clears it; a failed check never gets here.
  const everFree = [...new Set([...(prev?.everFree ?? []), ...Object.keys(prev?.models ?? {}), ...Object.keys(free)])].slice(-EVER_FREE_KEEP)
  // A check less than MISSING_GAP_MS after the last counted one keeps the counts as they are (reappearing still clears). A countedAt in the future (clock was wrong) counts and is reset to now.
  const counts = !Number.isFinite(prev?.countedAt) || prev.countedAt > now || now - prev.countedAt >= MISSING_GAP_MS
  const missing = {}
  for (const id of new Set([...everFree, ...roleIds])) {
    if (free[id] || !(/-free$/.test(id) || everFree.includes(id))) continue
    const before = prev?.missing?.[id] ?? 0
    if (counts) missing[id] = Math.min(before + 1, 1000)
    else if (before > 0) missing[id] = before
  }
  const explicitSelections = {}
  for (const [id, selection] of Object.entries(prev?.explicitSelections ?? {})) {
    if (free[id] && free[id].terms === selection.terms && free[id].tools === true && free[id].deprecated === false)
      explicitSelections[id] = { terms: selection.terms }
  }
  return {
    version: 1, checkedAt: now, checkNonce, lastAttemptAt: now, nextTryAfter: null, lastFailure: null,
    models: free, news: [...(prev?.news ?? []), ...fresh].slice(-NEWS_KEEP), newsSeq: seq, current, everFree, missing, countedAt: counts ? now : prev.countedAt, explicitSelections,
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
// `opts.roles` (default sub-small) names the roles to rewrite; `opts.fromIds`, when given, limits it to lines whose old
// model is in that set (so a role still on a free model is left alone).
// `opts.attach` ({ id, efforts }) also moves a top-level sub-small on the paid fallback to that free model.
export function rewriteConfig(text, newId, efforts = [], opts = {}) {
  const roles = opts.roles ?? ["sub-small"]
  const rolesRe = roles.map(esc).join("|")
  if (!validId(newId)) throw new Error("invalid model id")
  const lines = text.split("\n")
  const changed = []
  const notes = []
  const chainFor = new Set()
  const indentOf = (l) => /^\s*/.exec(l)[0].length
  lines.forEach((line, i) => {
    const m = new RegExp(`^(\\s+(?:${rolesRe}):\\s*)opencode-go/([^\\s#:"']+)(:[a-z]+)?(.*)$`).exec(line)
    if (!m) return
    if (opts.fromIds && !opts.fromIds.has(m[2])) return
    let j = i - 1
    while (j >= 0 && (lines[j].trim() === "" || lines[j].trim().startsWith("#") || indentOf(lines[j]) >= indentOf(line))) j--
    if (j < 0 || !/^\s*modelRoles:\s*$/.test(lines[j])) return
    if (m[2] === newId) return
    const role = /^\s+([^:\s]+):/.exec(line)[1]
    const preset = presetOf(lines, j)
    const level = m[3]?.slice(1)
    const keep = level && efforts.includes(level)
    if (level && !keep) notes.push(`dropped :${level} on line ${i + 1}: ${newId} does not list that level`)
    const suffix = keep ? m[3] : ""
    lines[i] = `${m[1]}opencode-go/${newId}${suffix}${m[4]}`
    changed.push({ line: i + 1, role, preset, from: `opencode-go/${m[2]}${m[3] ?? ""}`, to: `opencode-go/${newId}${suffix}` })
    chainFor.add(m[2])
  })
  const at = opts.attach ? paidSubSmallLine(lines) : -1
  if (at >= 0) {
    const { id, efforts: levels = [] } = opts.attach
    if (!validId(id)) throw new Error("invalid model id")
    const [, head, level, tail] = PAID_SUB_SMALL.exec(lines[at])
    const keep = level && levels.includes(level.slice(1))
    if (level && !keep) notes.push(`dropped ${level} on line ${at + 1}: ${id} does not list that level`)
    const suffix = keep ? level : ""
    lines[at] = `${head}opencode-go/${id}${suffix}${tail}`
    changed.push({ line: at + 1, role: "sub-small", preset: null, from: `${PAID_FALLBACK}${level ?? ""}`, to: `opencode-go/${id}${suffix}` })
  }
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

export function useModel({ stateDir, configPath, model, now = Date.now(), allowTrains = false, allowUnknown = false, beforeWrite, roles, fromIds, attach, explicit = true }) {
  const id = String(model ?? "").replace(/^opencode-go\//, "")
  if (!id) throw new Error("usage: use <model> [--allow-trains] [--allow-unknown]")
  if (!validId(id)) throw new Error("invalid model id: letters, digits, '.' '_' and '-' only")
  const selectionLock = explicit ? acquireLock(stateDir, Date.now(), LOCK_STALE_MS, "check.lock") : null
  if (explicit && !selectionLock) throw new Error("a free-model check is in progress; try again")
  try {
    const state = loadState(stateDir)
    if (!state || state.checkedAt == null) throw new Error("no saved check yet; run the check first")
    const entry = state.models?.[id]
    if (!entry) throw new Error(`${id} is not a known free model in the saved list; run the check, or pick one it lists`)
    if (entry.terms === "trains" && !allowTrains) throw new Error(`Refusing ${id}: it trains on your prompts. Pass --allow-trains to use it anyway.`)
    if (entry.terms === "unknown" && !allowUnknown) throw new Error(`Refusing ${id}: its data terms are unknown. Pass --allow-unknown to use it anyway.`)

    const target = realpathSync(configPath)
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = readFileSync(target, "utf8")
      const out = rewriteConfig(before, id, entry.efforts ?? [], { roles, fromIds, attach })
      if (out.changed.length === 0) {
        if (out.text === before && !before.split("\n").some((l) => new RegExp(`^\\s+(?:${(roles ?? ["sub-small"]).map(esc).join("|")}):\\s*opencode-go/`).test(l))) throw new Error(`no ${(roles ?? ["sub-small"]).join(" or ")} role in the config points at an opencode-go model; nothing to switch`)
        if (explicit) rememberExplicitSelection(stateDir, id, entry.terms, true)
        return { changed: [], backup: null, chain: false, notes: ["already using it"] }
      }
      const backup = join(stateDir, "backups", `config-${new Date(now).toISOString().replace(/[:.]/g, "-")}.yml`)
      mkdirSync(dirname(backup), { recursive: true })
      copyFileSync(target, backup)
      beforeWrite?.()
      if (readFileSync(target, "utf8") !== before) continue
      const mode = statSync(target).mode & 0o7777
      const tmp = `${target}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`
      writeFileSync(tmp, out.text)
      chmodSync(tmp, mode)
      try {
        renameSync(tmp, target)
        if (explicit) rememberExplicitSelection(stateDir, id, entry.terms, true)
      } catch (e) {
        try { copyFileSync(backup, target) } catch {}
        throw e
      }
      return { changed: out.changed, backup, chain: out.chain, notes: out.notes }
    }
    throw new Error("the config kept changing while switching; try again")
  } finally {
    if (selectionLock) releaseLock(selectionLock)
  }
}

const AUTO_ROLES = ["sub-small", "default"]
// ---- automatic switch ---------------------------------------------------------------------------------------------------
// `freeModelWatch.autoSwitch` in the config; on unless it is set to false there.
export function autoSwitchEnabled(configText) {
  let inBlock = false
  for (const line of String(configText).split("\n")) {
    if (/^freeModelWatch:\s*$/.test(line)) inBlock = true
    else if (/^\S/.test(line)) inBlock = false
    else if (inBlock && /^\s+autoSwitch:\s*(["']?)(false|no|off)\1\s*(#.*)?$/i.test(line)) return false
  }
  return true
}
export function freeModelWatchSettings(configText) {
  let inBlock = false
  const out = { onEveryStart: false, allowTrains: false, autoSwitch: true, attachWhenFree: false }
  for (const line of String(configText).split("\n")) {
    if (/^freeModelWatch:\s*$/.test(line)) inBlock = true
    else if (/^\S/.test(line)) inBlock = false
    else if (inBlock) {
      const m = /^\s+(onEveryStart|allowTrains|autoSwitch|attachWhenFree):\s*(["']?)(true|yes|on|false|no|off)\2\s*(#.*)?$/i.exec(line)
      if (m) {
        const key = m[1].toLowerCase()
        if (key === "oneverystart") out.onEveryStart = /^(true|yes|on)$/i.test(m[3])
        else if (key === "allowtrains") out.allowTrains = /^(true|yes|on)$/i.test(m[3])
        else if (key === "attachwhenfree") out.attachWhenFree = /^(true|yes|on)$/i.test(m[3])
        else out.autoSwitch = /^(true|yes|on)$/i.test(m[3])
      }
    }
  }
  return out
}

export const isEligibleFree = (model, allowTrains = false) =>
  Boolean(model && model.tools === true && model.deprecated === false &&
    (model.terms === "no-training" || (allowTrains && model.terms === "trains")))

export const eligibleSubSmall = (state, id, allowTrains = false) =>
  isEligibleFree(state?.models?.[id], allowTrains)

export const retainsExplicitCurrent = (state, id, entry = state?.models?.[id]) => {
  const selection = state?.explicitSelections?.[id]
  return Boolean(selection && entry && selection.terms === entry.terms && entry.tools === true && entry.deprecated === false &&
    (entry.terms === "trains" || entry.terms === "unknown"))
}

// The sync only recognises one-line `[...]` chain entries and would write a second key beside any other form.
const oneLineChains = (text, ids) => text.split("\n").every((line) => {
  const id = /^\s+["']?opencode-go\/([^\s:"']+)["']?\s*:/.exec(line)?.[1]
  return !ids.has(id) || /^\s+opencode-go\/[^\s:"']+:\s*\[.*\]\s*$/.test(line)
})
// The sync writes new entries two spaces under `fallbackChains:`; beside entries indented otherwise that breaks the YAML.
const syncIndent = (text) => {
  const lines = text.split("\n")
  const start = lines.findIndex((line) => /^\s*fallbackChains:\s*$/.test(line))
  if (start < 0) return false
  const first = lines.slice(start + 1).find((line) => line.trim() && !line.trim().startsWith("#"))
  const indent = (line) => /^\s*/.exec(line)[0].length
  return !first || indent(first) <= indent(lines[start]) || indent(first) === indent(lines[start]) + 2
}
// Attaching needs the route sync to run afterwards, or the new model would have no Haiku fallback chain.
const canSyncRoutes = (text, state, ids) => /^\s*task:\s*$/m.test(text) && syncIndent(text) &&
  oneLineChains(text, ids) && Object.values(state.models ?? {}).every((model) => typeof model?.tools === "boolean" && typeof model?.deprecated === "boolean")

export function refreshSubSmall({ stateDir, configPath, now = Date.now(), allowTrains = false, attach = false, beforeWrite }) {
  const state = loadState(stateDir)
  if (!state?.checkedAt) return { reason: "no saved free list yet" }
  let text
  try { text = readFileSync(configPath, "utf8") } catch { return { reason: "config unreadable" } }
  const held = roleHoldings(text).filter((h) => h.role === "sub-small")
  const eligible = Object.entries(state.models)
    .filter(([id]) => eligibleSubSmall(state, id, allowTrains))
    .sort(([a, x], [b, y]) => {
      const xn = x.terms === "no-training" ? 0 : 1
      const yn = y.terms === "no-training" ? 0 : 1
      return xn - yn || a.localeCompare(b)
    })
  // Every model the route sync would write a chain for.
  const routed = new Set([...eligible.map(([id]) => id), ...roleHoldings(text).map((h) => h.id)])
  const attaching = attach && autoSwitchEnabled(text) && hasPaidSubSmall(text) && canSyncRoutes(text, state, routed)
  if (!held.length && !attaching) return { reason: "no sub-small opencode-go model" }
  if (!eligible.length) return { reason: "no eligible tool-capable free model" }
  const replaceable = held.filter((h) => wasFree(state, h.id))
  if (!replaceable.length && !attaching) return { reason: "no sub-small model known to be free" }
  const current = replaceable[0]?.id
  const currentEntry = state.models[current]
  const currentEligible = isEligibleFree(currentEntry, allowTrains)
  let chosen = (currentEligible && currentEntry.terms === "no-training") || retainsExplicitCurrent(state, current, currentEntry)
    ? current
    : eligible[0][0]
  if (!attaching && chosen === current && held.every((h) => h.id === chosen)) return { reason: "already eligible", to: chosen }
  // The attached model is always the first eligible one, whatever a preset currently holds.
  const attachTo = attaching ? eligible[0][0] : undefined
  // A preset's explicit choice that needs a CLI opt-in must not fail the attach: write an eligible model instead.
  if (attaching && !eligibleSubSmall(state, chosen, allowTrains)) chosen = attachTo
  const fromIds = new Set(replaceable.map((h) => h.id).filter((id) => id !== chosen && !(attaching && retainsExplicitCurrent(state, id))))
  const lock = acquireLock(stateDir, now, LOCK_STALE_MS, "switch.lock")
  if (!lock) return { reason: "another session is switching" }
  let r
  try {
    r = useModel({ stateDir, configPath, model: chosen, now, allowTrains, beforeWrite, roles: ["sub-small"], fromIds, attach: attaching ? { id: attachTo, efforts: state.models[attachTo].efforts ?? [] } : undefined, explicit: false })
  } finally { releaseLock(lock) }
  const from = [...fromIds, ...(attaching ? [PAID_FALLBACK] : [])].join(", ")
  const to = attachTo ?? chosen
  return r.changed.length ? { from, to, efforts: state.models[chosen].efforts ?? [], ...r } : { reason: "already switched", to }
}





// Moves sub-small and default off an opencode-go model that was free and is gone, onto the first free no-training model
// (ids sorted; trains/unknown/paid/other providers are never picked). The low tier stays on a working free model, so
// both roles move wherever they hold that exact gone model, top level and in presets, in one write; every other line
// stays byte for byte. "Gone" needs positive evidence the model was free (id ends in -free, or the saved state
// recorded it free earlier) and absence from two successful checks in a row (`missing` in the state); a paid model, or
// one with no such history, is never touched. Reads saved state only (no network); the write is useModel's (backup,
// re-read, atomic rename, chain copied). A lock makes one of several sessions starting together do the switch; one that
// cannot get the lock skips quietly. Returns { from, to, roles, presets, backup, chain, notes } when it switched, else { reason }.
export function autoSwitch({ stateDir, configPath, now = Date.now(), lockStaleMs = LOCK_STALE_MS, beforeWrite }) {
  let lock = null
  try {
    lock = acquireLock(stateDir, now, lockStaleMs, "switch.lock")
    if (!lock) return { reason: "another session is switching" }
    const text = readFileSync(configPath, "utf8")
    if (!autoSwitchEnabled(text)) return { reason: "autoSwitch is off" }
    const held = roleHoldings(text)
    if (!held.length) return { reason: "neither sub-small nor default is an opencode-go model" }
    const state = loadState(stateDir)
    if (!state || state.checkedAt == null || Object.keys(state.models).length === 0) return { reason: "no saved free list yet" }
    const goneIds = new Set(held.map((h) => h.id).filter((id) => !state.models[id] && wasFree(state, id) && (state.missing[id] ?? 0) >= MISSING_CHECKS))
    if (!goneIds.size) return { reason: "no role model is known to be gone" }
    const from = [...goneIds].join(", ")
    const to = Object.keys(state.models)
      .filter((id) => validId(id) && !goneIds.has(id) && isEligibleFree(state.models[id]) &&
        state.models[id].terms === "no-training")
      .sort()[0]
    if (!to) return { from, reason: "no no-training free model is available to switch to" }
    const r = useModel({ stateDir, configPath, model: to, now, roles: AUTO_ROLES, fromIds: goneIds, beforeWrite, explicit: false })
    if (!r.changed.length) return { reason: "already switched" }
    return {
      from, to, roles: [...new Set(r.changed.map((c) => c.role))], presets: [...new Set(r.changed.map((c) => c.preset).filter(Boolean))],
      backup: r.backup, chain: r.chain, notes: r.notes,
    }
  } catch (e) {
    return { reason: `auto switch failed: ${clean(e?.message ?? e)}` }
  } finally {
    if (lock) releaseLock(lock)
  }
}
