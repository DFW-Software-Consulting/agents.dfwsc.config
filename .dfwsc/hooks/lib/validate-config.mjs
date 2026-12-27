import { delegationIssues } from './delegation.mjs'
// Shared by CLI diagnostics, verification, and host config loading. No defaults are enabled here.
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const strings = value => Array.isArray(value) && value.every(v => typeof v === 'string' && v.trim())
export function validateConfig(config) {
  const errors = [], warnings = []
  const bad = (path, reason) => errors.push(`${path}: ${reason}`)
  if (!object(config)) return { valid: false, ready: false, errors: ['config: expected an object'], delegationErrors: [], warnings }
  if (config.schemaVersion !== undefined && config.schemaVersion !== 1) bad('schemaVersion', 'supported version is 1')
  const commands = config.verification?.commands
  if (config.verification !== undefined) {
    if (!object(config.verification)) bad('verification', 'expected an object')
    if (!Array.isArray(commands)) bad('verification.commands', 'expected an array')
    else {
      const ids = new Set()
      commands.forEach((command, i) => {
        const path = `verification.commands[${i}]`
        if (typeof command === 'string' && command.trim()) return
        if (!object(command)) { bad(path, 'expected a nonempty string or structured check'); return }
        if (typeof command.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(command.id) || ids.has(command.id)) bad(`${path}.id`, 'expected a unique stable ID')
        ids.add(command.id)
        if (typeof command.executable !== 'string' || !command.executable.trim()) bad(`${path}.executable`, 'expected a nonempty executable')
        if (!Array.isArray(command.args) || command.args.some(a => typeof a !== 'string' || a.includes('\0'))) bad(`${path}.args`, 'expected string argv without NUL')
        if (!Number.isSafeInteger(command.timeoutMs) || command.timeoutMs <= 0 || command.timeoutMs > 2147483647) bad(`${path}.timeoutMs`, 'expected a positive integer up to 2147483647')
      })
    }
    if (object(config.verification) && config.verification.inputs !== undefined && (!strings(config.verification.inputs) || config.verification.inputs.some(p => p.startsWith('/') || p.includes('\\') || p.split('/').some(s => !s || s === '.' || s === '..')))) bad('verification.inputs', 'expected project-relative file paths without traversal')
  }
  const safety = config.safety
  const policies = {
    completion: ['enabled', 'hosts'], secrets: ['enabled'], pr: ['enabled'],
    publicText: ['enabled', 'blockedTerms', 'allowEmails'],
    sharedDatabase: ['enabled', 'denySchemaChanges', 'requireWhereForUpdateDelete', 'allowedTables', 'deniedTables'],
    subagents: ['requireModel', 'requireAcceptanceCriteria', 'requireDelegatedEdits'],
    readLimits: ['enabled', 'maxBytes', 'maxLines'],
    delegation: ['enabled', 'role', 'tier', 'preset', 'model', 'override', 'fallback', 'roles', 'presets', 'overrides'],
    responses: ['requireHandbackChecklist', 'maxTokens'],
  }
  if (safety !== undefined) {
    if (!object(safety)) bad('safety', 'expected an object')
    else {
      const known = ['requireVerificationBeforePush', 'requireLinkedWorktree', 'protectedBranches', ...Object.keys(policies)]
      for (const key of Object.keys(safety)) if (!known.includes(key)) warnings.push(`safety.${key}: unknown policy key`)
      for (const key of ['requireVerificationBeforePush', 'requireLinkedWorktree']) {
        if (safety[key] !== undefined && typeof safety[key] !== 'boolean') bad(`safety.${key}`, 'expected a boolean')
      }
      if (safety.protectedBranches !== undefined && !strings(safety.protectedBranches)) bad('safety.protectedBranches', 'expected nonempty branch strings')
      for (const [name, keys] of Object.entries(policies)) {
        const policy = safety[name]
        if (policy === undefined || name === 'delegation') continue // delegation shape is validated by delegationIssues
        if (!object(policy)) { bad(`safety.${name}`, 'expected an object'); continue }
        for (const key of Object.keys(policy)) {
          const path = `safety.${name}.${key}`, value = policy[key]
          if (!keys.includes(key)) { warnings.push(`${path}: unknown policy key`); continue }
          if (['hosts', 'blockedTerms', 'allowedTables', 'deniedTables'].includes(key)) {
            if (!strings(value) || (key === 'hosts' && value.some(h => !['claude', 'codex', 'opencode', 'omp'].includes(h)))) bad(path, 'expected an array of supported strings')
          } else if (['maxBytes', 'maxLines', 'maxTokens'].includes(key)) {
            if (!Number.isSafeInteger(value) || value <= 0) bad(path, 'expected a positive integer')
          } else if (name === 'delegation' && ['role', 'tier', 'preset', 'model', 'override'].includes(key)) {
            if (typeof value !== 'string' || !value.trim()) bad(path, 'expected a nonempty string')
          } else if (name === 'delegation' && key === 'fallback') {
            if (!strings(value)) bad(path, 'expected an array of strings')
          } else if (name === 'delegation' && ['roles', 'presets', 'overrides'].includes(key)) {
            if (!object(value)) bad(path, 'expected an object')
          } else if (typeof value !== 'boolean') bad(path, 'expected a boolean')
        }
      }
    }
  }
  if (config.review !== undefined && !object(config.review)) bad('review', 'expected an object')
  if (config.review?.highRiskPaths !== undefined && !strings(config.review.highRiskPaths)) bad('review.highRiskPaths', 'expected path strings')
  // Delegation problems are reported in `errors` (doctor/init) and separately in `delegationErrors`, so the
  // host gates can fail only delegation requests closed instead of treating the whole config as malformed.
  const delegationErrors = []
  for (const [name, value] of [['delegation', config.delegation], ['safety.delegation', config.safety?.delegation]]) {
    for (const issue of delegationIssues(value, name)) delegationErrors.push(issue)
  }
  errors.push(...delegationErrors)
  return { valid: errors.length === 0, ready: errors.length === 0 && Array.isArray(commands) && commands.length > 0, errors, delegationErrors, warnings }
}
