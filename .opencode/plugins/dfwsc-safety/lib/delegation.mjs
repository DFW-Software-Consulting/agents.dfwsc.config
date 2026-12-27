import { createHash } from 'node:crypto'
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'

export const DELEGATION_POOLS = Object.freeze({
  high: Object.freeze(['Astra', 'Fable']),
  standard: Object.freeze(['openai-codex/gpt-5.6-sol', 'Sonnet']),
  small: Object.freeze(['opencode-go/subq-savant-1.4-free', 'Haiku']),
})

/** Approved-pool model each host's pinned `dfwsc-reviewer` definition runs when a request names no model. */
export const HOST_REVIEWER_MODELS = Object.freeze({ claude: 'Sonnet', codex: 'openai-codex/gpt-5.6-sol' })

/** The literal `model` value written in each host's reviewer file (Codex agent files take a bare model slug). */
export const HOST_REVIEWER_PINS = Object.freeze({ claude: 'Sonnet', codex: 'gpt-5.6-sol' })

/** The pool member each host runs for a tier; model-less resolution and hints name these, never another host's model. */
const NON_CLAUDE_TIER_MODELS = Object.freeze({ high: 'Astra', standard: 'openai-codex/gpt-5.6-sol', small: 'opencode-go/subq-savant-1.4-free' })
export const HOST_TIER_MODELS = Object.freeze({
  claude: Object.freeze({ high: 'Fable', standard: 'Sonnet', small: 'Haiku' }),
  codex: NON_CLAUDE_TIER_MODELS,
  opencode: NON_CLAUDE_TIER_MODELS,
})

const TIERS = Object.freeze(['high', 'standard', 'small'])
const ROLE_ALIASES = Object.freeze({ reviewer: 'reviewer', review: 'reviewer', dfwscreviewer: 'reviewer' })
const PRESET_ALIASES = Object.freeze({ high: 'high', standard: 'standard', default: 'standard', small: 'small', fast: 'small', careful: 'high' })
const modelSet = new Set(Object.values(DELEGATION_POOLS).flat())
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const string = value => typeof value === 'string' && value.trim() ? value.trim() : null

/** Canonical role name, or null when no role was named (a role-less request has no role policy). */
export function normalizeRole(value) {
  const role = string(value)
  if (!role) return null
  const compact = role.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (ROLE_ALIASES[compact]) return ROLE_ALIASES[compact]
  return role.replace(/[^a-z0-9]+(.)/gi, (_, c) => c.toUpperCase()).replace(/^[A-Z]/, c => c.toLowerCase())
}

export function normalizeTier(value) {
  const tier = string(value)?.toLowerCase()
  return TIERS.includes(tier) ? tier : null
}

export function normalizePreset(value) {
  const preset = string(value)?.toLowerCase()
  return PRESET_ALIASES[preset] ?? null
}

export function isAllowedModel(value) {
  return Boolean(cleanModel(value))
}

function cleanModel(value) {
  const candidate = string(value)
  if (!candidate) return null
  if (modelSet.has(candidate)) return candidate
  const lower = candidate.toLowerCase()
  const models = [...modelSet]
  // Codex names models by bare slug (`gpt-5.6-sol`); a bare slug resolves to the provider-prefixed pool member.
  return models.find(model => model.toLowerCase() === lower)
    ?? (candidate.includes('/') ? null : models.find(model => model.includes('/') && model.slice(model.indexOf('/') + 1).toLowerCase() === lower) ?? null)
}

export function normalizeModel(value) {
  return cleanModel(value) ?? value
}

function tierForModel(model) {
  return TIERS.find(tier => DELEGATION_POOLS[tier].includes(model)) ?? null
}

/**
 * Cross-host pairing: the pools are equivalence pairs (Astra/Fable, openai-codex/gpt-5.6-sol/Sonnet,
 * opencode-go/subq-savant-1.4-free/Haiku). A model maps to the calling host's member of its own tier, so the tier
 * never changes; the host's own model maps to itself. Without a known host the model is kept as written.
 */
export function pairedModel(model, host) {
  const tier = tierForModel(model)
  return (tier && HOST_TIER_MODELS[host]?.[tier]) || model
}

function modelForTier(tier, preferred) {
  const pool = DELEGATION_POOLS[tier]
  return pool.includes(preferred) ? preferred : pool[0]
}

function firstModel(value) {
  if (typeof value === 'string') return cleanModel(value)
  if (Array.isArray(value)) return value.map(cleanModel).find(Boolean) ?? null
  if (object(value)) return firstModel(value.model) ?? firstModel(value.value) ?? firstModel(value.target) ?? firstModel(value.models)
  return null
}

/**
 * Resolve one delegation request. Invalid active model overrides are ignored, never propagated.
 * `fallback` is a resolution fallback, not a runtime retry: its first tier is used only when no model, tier,
 * preset, or override selects one; later entries are kept (normalized, deduplicated) as declared order only.
 */
export function resolveDelegation(input = {}, options = {}) {
  const source = object(input) ? input : {}
  const role = normalizeRole(options.role ?? source.role ?? source.agent ?? source.subagent_type)
  const requestedModel = cleanModel(options.model ?? source.model)
  const requestedTier = normalizeTier(options.tier ?? source.tier)
  const preset = normalizePreset(options.preset ?? source.preset)
  const override = cleanModel(options.override ?? source.override)
  const rawFallback = options.fallback ?? source.fallback
  const fallback = Array.isArray(rawFallback) ? rawFallback.map(normalizeTier).filter(Boolean) : []
  const tier = tierForModel(requestedModel) ?? requestedTier ?? preset ?? tierForModel(override) ?? fallback[0] ?? 'standard'
  const resolvedTier = override ? (tierForModel(override) ?? tier) : tier
  const preferred = override ?? requestedModel
  const model = override ?? (requestedModel ?? modelForTier(resolvedTier, preferred))
  return { role, tier: resolvedTier, preset: preset ?? resolvedTier, override, fallback: [...new Set(fallback)], model }
}

const ENTRY_KEYS = ['role', 'tier', 'preset', 'model', 'override', 'fallback']
const ROOT_KEYS = ['enabled', ...ENTRY_KEYS, 'roles', 'presets', 'overrides']
const compactRole = name => name.toLowerCase().replace(/[^a-z0-9]/g, '')

/** Canonical key an `overrides` entry is stored under: preset, then reviewer alias, then approved model, else as written. */
function overrideKey(name) {
  const preset = normalizePreset(name)
  if (preset) return preset
  if (ROLE_ALIASES[compactRole(name)]) return normalizeRole(name)
  return cleanModel(name) ?? name
}

/** Every configured delegation value that cannot be honored, as `path: reason` strings. Empty when the config is sound. */
export function delegationIssues(value, base = 'delegation') {
  if (value === undefined || typeof value === 'boolean') return []
  if (!object(value)) return [`${base}: expected an object or boolean`]
  const issues = []
  const checkEntry = (entry, path, nested) => {
    const allowed = nested ? ENTRY_KEYS : ROOT_KEYS
    for (const key of Object.keys(entry)) if (!allowed.includes(key)) issues.push(`${path}.${key}: unknown delegation key; use ${allowed.join(', ')}`)
    if (Object.hasOwn(entry, 'enabled') && !nested && typeof entry.enabled !== 'boolean') issues.push(`${path}.enabled: expected a boolean`)
    if (Object.hasOwn(entry, 'role') && !string(entry.role)) issues.push(`${path}.role: expected a nonempty role name`)
    if (Object.hasOwn(entry, 'tier') && !normalizeTier(entry.tier)) issues.push(`${path}.tier: unsupported tier ${JSON.stringify(entry.tier)}; use ${TIERS.join(', ')}`)
    if (Object.hasOwn(entry, 'preset') && !normalizePreset(entry.preset)) issues.push(`${path}.preset: unsupported preset ${JSON.stringify(entry.preset)}; use ${Object.keys(PRESET_ALIASES).join(', ')}`)
    for (const field of ['model', 'override']) {
      if (Object.hasOwn(entry, field) && !cleanModel(entry[field])) issues.push(`${path}.${field}: unapproved model ${JSON.stringify(entry[field])}`)
    }
    if (Object.hasOwn(entry, 'fallback')) {
      if (!Array.isArray(entry.fallback)) issues.push(`${path}.fallback: expected an array of tiers`)
      else entry.fallback.forEach((tier, index) => { if (!normalizeTier(tier)) issues.push(`${path}.fallback[${index}]: unsupported tier ${JSON.stringify(tier)}; use ${TIERS.join(', ')}`) })
    }
    if (nested) return
    for (const key of ['roles', 'presets', 'overrides']) {
      if (Object.hasOwn(entry, key) && !object(entry[key])) issues.push(`${path}.${key}: expected an object`)
    }
    const seen = (names, canonical, label) => {
      const keys = new Map()
      for (const name of names) {
        const key = canonical(name)
        if (keys.has(key)) issues.push(`${path}.${label}.${name}: duplicates ${label}.${keys.get(key)} after normalization`)
        else keys.set(key, name)
      }
    }
    const roleNames = object(entry.roles) ? Object.keys(entry.roles) : []
    const presetNames = object(entry.presets) ? Object.keys(entry.presets) : []
    for (const [key, names] of [['roles', roleNames], ['presets', presetNames]]) {
      if (!object(entry[key])) continue
      for (const name of names) {
        const item = entry[key][name]
        if (key === 'presets' && !normalizePreset(name)) issues.push(`${path}.presets.${name}: unknown preset; use ${Object.keys(PRESET_ALIASES).join(', ')}`)
        if (!object(item)) { issues.push(`${path}.${key}.${name}: expected an object`); continue }
        checkEntry(item, `${path}.${key}.${name}`, true)
      }
    }
    seen(roleNames, name => normalizeRole(name) ?? name, 'roles')
    seen(presetNames, name => normalizePreset(name) ?? name, 'presets')
    if (object(entry.overrides)) {
      const definedRoles = new Set(roleNames.map(name => normalizeRole(name)))
      const names = Object.keys(entry.overrides)
      for (const name of names) {
        const known = normalizePreset(name) || ROLE_ALIASES[compactRole(name)] || cleanModel(name) || definedRoles.has(normalizeRole(name))
        if (!known) issues.push(`${path}.overrides.${name}: unknown override key; use a preset, a configured role, or an approved model`)
        if (!cleanModel(entry.overrides[name])) issues.push(`${path}.overrides.${name}: unapproved model ${JSON.stringify(entry.overrides[name])}`)
      }
      seen(names, overrideKey, 'overrides')
    }
  }
  checkEntry(value, base, false)
  return issues
}

/** Normalize only delegation-owned values while preserving unrelated policy keys. */
export function normalizeDelegation(value) {
  if (!object(value)) return value
  const owned = ['role', 'tier', 'preset', 'model', 'override', 'fallback', 'roles', 'presets', 'overrides']
  if (!owned.some(key => Object.hasOwn(value, key))) return { ...value }
  const result = { ...value }
  if (Object.hasOwn(result, 'role')) result.role = normalizeRole(result.role) ?? result.role
  if (Object.hasOwn(result, 'tier')) result.tier = normalizeTier(result.tier) ?? result.tier
  if (Object.hasOwn(result, 'preset')) result.preset = normalizePreset(result.preset) ?? result.preset
  if (Object.hasOwn(result, 'model')) result.model = cleanModel(result.model) ?? result.model
  if (Array.isArray(result.fallback)) result.fallback = [...new Set(result.fallback.map(tier => normalizeTier(tier) ?? tier))]
  if (Object.hasOwn(result, 'override')) result.override = cleanModel(result.override) ?? result.override
  for (const key of ['roles', 'presets']) {
    if (!object(result[key])) continue
    result[key] = Object.fromEntries(Object.entries(result[key]).map(([name, entry]) => {
      if (!object(entry)) return [name, entry]
      const next = { ...entry }
      if (Object.hasOwn(next, 'role')) next.role = normalizeRole(next.role) ?? next.role
      if (Object.hasOwn(next, 'tier')) next.tier = normalizeTier(next.tier) ?? next.tier
      if (Object.hasOwn(next, 'preset')) next.preset = normalizePreset(next.preset) ?? next.preset
      for (const field of ['model', 'override']) {
        if (Object.hasOwn(next, field)) next[field] = cleanModel(next[field]) ?? next[field]
      }
      if (Array.isArray(next.fallback)) next.fallback = [...new Set(next.fallback.map(tier => normalizeTier(tier) ?? tier))]
      return [name, next]
    }))
  }
  if (object(result.overrides)) {
    // If normalization would merge keys, every key stays as written so no value is ever dropped.
    const entries = Object.entries(result.overrides)
    const collides = new Set(entries.map(([name]) => overrideKey(name))).size < entries.length
    result.overrides = Object.fromEntries(entries.map(([name, model]) => [collides ? name : overrideKey(name), cleanModel(model) ?? model]))
  }
  return result
}

/** Resolve a config's known delegation paths; arbitrary/user-owned paths are not inspected. */
export function resolveConfigDelegation(config = {}, request = {}, { host } = {}) {
  const root = object(config) ? config : {}
  const value = object(root.delegation) ? root.delegation : object(root.safety?.delegation) ? root.safety.delegation : {}
  // Both configured paths are checked, so an invalid block can never be bypassed by a valid sibling.
  const issues = [...delegationIssues(root.delegation, 'delegation'), ...delegationIssues(root.safety?.delegation, 'safety.delegation')]
  if (issues.length) {
    return { role: normalizeRole(request.role ?? request.agent ?? request.subagent_type ?? (typeof value.role === 'string' ? value.role : null)), tier: null, preset: null, override: null, fallback: [], model: null, valid: false, compatible: false, enforceable: false, reason: `Invalid delegation configuration: ${issues.join('; ')}. Fix delegation / safety.delegation in .dfwsc/config.json (run doctor to list every issue); subagent requests are denied until then.` }
  }
  if (!Object.keys(value).some(key => key !== 'enabled') || value.enabled === false) return null
  const role = normalizeRole(request.role ?? request.agent ?? request.subagent_type ?? value.role)
  const roles = object(value.roles) ? value.roles : {}
  const roleEntry = Object.entries(roles).find(([name]) => role && normalizeRole(name) === role)?.[1]
  const roleValue = object(roleEntry) ? roleEntry : {}
  const requestPreset = normalizePreset(request.preset)
  const requestedPreset = requestPreset ?? normalizePreset(roleValue.preset ?? value.preset)
  const presetEntries = object(value.presets) ? value.presets : {}
  const presetValue = requestedPreset
    ? Object.entries(presetEntries).find(([name]) => normalizePreset(name) === requestedPreset)?.[1]
    : undefined
  const preset = object(presetValue) ? presetValue : {}
  const overrides = object(value.overrides) ? value.overrides : {}
  const roleOverride = Object.entries(overrides).find(([name]) => {
    const normalized = normalizeRole(name)
    return normalized && role && normalized === role
  })?.[1]
  const presetOverride = Object.entries(overrides).find(([name]) => {
    const normalized = normalizePreset(name)
    return normalized && requestedPreset && normalized === requestedPreset
  })?.[1]
  const requestedOverrideModel = cleanModel(request.model)
  const modelOverride = Object.entries(overrides).find(([name]) => {
    const normalized = cleanModel(name)
    return normalized && requestedOverrideModel && normalized === requestedOverrideModel
  })?.[1]
  // A configured override is mapped to the calling host's member of its own tier, exactly like a configured model.
  const configuredOverrideRaw = cleanModel(roleValue.override) ?? cleanModel(roleOverride) ?? cleanModel(preset.override) ?? cleanModel(presetOverride) ?? cleanModel(value.override) ?? cleanModel(modelOverride)
  const configuredOverride = configuredOverrideRaw ? pairedModel(configuredOverrideRaw, host) : null
  const merged = { ...value, ...preset, ...roleValue }
  if (configuredOverride) merged.override = configuredOverride
  const requested = string(request.model)
  const requestedModel = cleanModel(requested)
  // A present non-string model (number, boolean, object, array) is never an approved model; absent/null/blank stay model-less.
  const nonStringModel = request.model !== undefined && request.model !== null && typeof request.model !== 'string'
  const unsupported = nonStringModel || (requested && !requestedModel)
  if (unsupported) {
    return { role, tier: null, preset: requestedPreset ?? null, override: null, fallback: [], model: null, valid: false, compatible: false, enforceable: false, reason: 'Unsupported requested model' }
  }
  // A configured tier (or configured preset) is policy: requested models/tiers/presets must stay inside it.
  const policyTier = normalizeTier(merged.tier) ?? normalizePreset(roleValue.preset ?? value.preset)
  const requestTiers = [tierForModel(requestedModel), normalizeTier(request.tier), requestPreset].filter(Boolean)
  const overrideConflict = Boolean(configuredOverride && requestedModel && pairedModel(requestedModel, host) !== configuredOverride)
  const tierConflict = Boolean(!configuredOverride && policyTier && requestTiers.some(tier => tier !== policyTier))
  const incompatible = overrideConflict || tierConflict
  const resolved = resolveDelegation(merged, {
    ...request,
    role,
    preset: requestedPreset,
    tier: policyTier ?? request.tier,
    model: configuredOverride ? undefined : request.model,
    override: configuredOverride,
  })
  // A model-less request resolves to the calling host's own pool member for the resolved tier, so a deny hint never
  // names another host's model. A configured `model` (top-level, role, or preset) is resolved the same way, explicitly
  // through pairing: kept when it is the host's own, mapped to its pair otherwise, never changing tier. Only the
  // reviewer's pinned definition makes that model enforceable; for any other role, or a tier the pin does not
  // cover, the host's model must be requested explicitly.
  const configuredModel = !incompatible && !requestedModel && !configuredOverride ? cleanModel(merged.model) : null
  const hostModel = incompatible || requestedModel || configuredOverride ? undefined
    : configuredModel ? pairedModel(configuredModel, host)
    : HOST_TIER_MODELS[host]?.[resolved.tier]
  if (hostModel) resolved.model = hostModel
  const hostPinned = Boolean(hostModel && role === 'reviewer' && hostModel === HOST_REVIEWER_MODELS[host])
  const reason = overrideConflict ? 'Requested model conflicts with the configured delegation override'
    : tierConflict ? `Requested model, tier, or preset conflicts with the configured ${policyTier} tier`
    : undefined
  // An explicit model from the other side of a pair is not the host's own: it cannot run here, so it is not enforceable
  // and `pair` names the host's member of that tier for the deny hint.
  const pair = !incompatible && requestedModel && pairedModel(requestedModel, host) !== requestedModel ? pairedModel(requestedModel, host) : null
  // Codex runs only the bare standard slug (`gpt-5.6-sol`): any other explicit model (the provider-prefixed form, or a
  // high or small member) is not runnable there, so it is not enforceable.
  const unrunnableOnCodex = host === 'codex' && Boolean(requestedModel) && !(requestedModel === HOST_TIER_MODELS.codex?.standard && !requested.includes('/'))
  return { ...resolved, valid: true, compatible: !incompatible, enforceable: Boolean(requestedModel && !pair && !unrunnableOnCodex) || hostPinned, ...(pair ? { pair, requestedModel } : {}), ...(reason ? { reason } : {}) }
}

export function delegationNotice(resolved) {
  return `Delegating: ${resolved.role ?? 'unspecified'} → ${resolved.model} (${resolved.tier})`
}

const digest = content => createHash('sha256').update(content).digest('hex')
const delegationPaths = new Set(['delegation', 'safety.delegation'])
function pathValue(root, path) {
  return path === 'delegation' ? root.delegation : root.safety?.delegation
}
function setPath(root, path, value) {
  if (path === 'delegation') root.delegation = value
  else root.safety = { ...root.safety, delegation: value }
}
function jsonValueRange(text, segments) {
  const whitespace = index => {
    while (/\s/.test(text[index] ?? '')) index++
    return index
  }
  const stringEnd = start => {
    let index = start + 1
    for (; index < text.length; index++) {
      if (text[index] === '\\') index++
      else if (text[index] === '"') return index + 1
    }
    return -1
  }
  const valueEnd = start => {
    const opener = text[start]
    if (opener !== '{' && opener !== '[') {
      if (opener === '"') return stringEnd(start)
      let index = start
      while (index < text.length && !/[,\]}]/.test(text[index])) index++
      return index
    }
    const closer = opener === '{' ? '}' : ']'
    let depth = 0
    let index = start
    let quote = false
    for (; index < text.length; index++) {
      const char = text[index]
      if (quote) {
        if (char === '\\') index++
        else if (char === '"') quote = false
        continue
      }
      if (char === '"') quote = true
      else if (char === opener) depth++
      else if (char === closer && --depth === 0) return index + 1
    }
    return -1
  }
  const objectValue = (objectStart, segment) => {
    if (text[objectStart] !== '{') return null
    let index = objectStart + 1
    while (index < text.length && text[index] !== '}') {
      index = whitespace(index)
      if (text[index] === '}') return null
      if (text[index] !== '"') return null
      const keyStart = index
      const keyEnd = stringEnd(index)
      if (keyEnd < 0) return null
      let key
      try { key = JSON.parse(text.slice(keyStart, keyEnd)) } catch { return null }
      index = whitespace(keyEnd)
      if (text[index] !== ':') return null
      const valueStart = whitespace(index + 1)
      const end = valueEnd(valueStart)
      if (end < 0) return null
      if (key === segment) return { start: valueStart, end }
      index = whitespace(end)
      if (text[index] === ',') index++
    }
    return null
  }
  let objectStart = 0
  for (const segment of segments) {
    objectStart = whitespace(objectStart)
    const found = objectValue(objectStart, segment)
    if (!found) return null
    if (segment === segments.at(-1)) return found
    objectStart = found.start
  }
  return null
}

/** Hash-checked, atomic migration of known delegation paths. Refuses malformed/concurrent edits. */
export function migrateDelegationConfig({ path, expectedHash, write = true } = {}) {
  if (typeof path !== 'string' || !path) return { ok: false, reason: 'config path is required' }
  let before, stat
  try { before = readFileSync(path, 'utf8'); stat = statSync(path) } catch (error) { return { ok: false, reason: `cannot read config: ${error.message}` } }
  if (expectedHash && digest(before) !== expectedHash) return { ok: false, reason: 'config hash mismatch' }
  let parsed
  try { parsed = JSON.parse(before.replace(/^\uFEFF/, '')) } catch { return { ok: false, reason: 'config is malformed JSON' } }
  if (!object(parsed)) return { ok: false, reason: 'config root is not an object' }
  const paths = [...delegationPaths].filter(name => pathValue(parsed, name) !== undefined)
  // Invalid values are kept verbatim: migration never deletes user intent, it reports it.
  const warnings = paths.flatMap(name => delegationIssues(pathValue(parsed, name), name).map(issue => `${issue} (kept unchanged; delegation requests are denied until fixed)`))
  if (!paths.length) return { ok: true, changed: false, content: before, warnings }
  const replacements = []
  for (const name of paths) {
    const segments = name.split('.')
    const original = segments.reduce((node, key) => node?.[key], parsed)
    const normalized = object(original) ? normalizeDelegation(original) : original
    if (JSON.stringify(original) === JSON.stringify(normalized)) continue
    const range = jsonValueRange(before, segments)
    if (!range) return { ok: false, reason: 'config delegation path could not be located' }
    const lineStart = before.lastIndexOf('\n', range.start - 1) + 1
    const lineIndent = /^[ \t]*/.exec(before.slice(lineStart, range.start))?.[0] ?? ''
    const eol = before.includes('\r\n') ? '\r\n' : '\n'
    const rendered = JSON.stringify(normalized, null, 2).replace(/\n/g, eol + lineIndent)
    replacements.push({ ...range, text: rendered })
  }
  let after = before
  for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
    after = after.slice(0, replacement.start) + replacement.text + after.slice(replacement.end)
  }
  if (after === before) return { ok: true, changed: false, content: before, warnings }
  if (!write) return { ok: true, changed: true, content: after, hash: digest(after), warnings }
  try {
    const current = readFileSync(path, 'utf8')
    const currentStat = statSync(path)
    if (digest(current) !== digest(before) || currentStat.mtimeMs !== stat.mtimeMs || currentStat.size !== stat.size) return { ok: false, reason: 'config changed during migration' }
    const temporary = `${path}.dfwsc-migration-${process.pid}`
    try {
      writeFileSync(temporary, after, { encoding: 'utf8', flag: 'wx' })
      renameSync(temporary, path)
    } catch (error) {
      try { unlinkSync(temporary) } catch {}
      throw error
    }
  } catch (error) { return { ok: false, reason: `config migration refused: ${error.message}` } }
  return { ok: true, changed: true, content: after, hash: digest(after), warnings }
}
