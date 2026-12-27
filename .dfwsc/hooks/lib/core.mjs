import { inspectCommand } from './gates/command-rules.mjs'
import { inspectPublicText } from './gates/public-text.mjs'
import { inspectSharedDatabase } from './gates/shared-db.mjs'
import { inspectSubagent } from './gates/subagent.mjs'
import { inspectRead } from './gates/read-limit.mjs'
import { inspectWorktreeEdit, inspectWorktreeShell } from './gates/worktree.mjs'
import { inspectVerification } from './gates/verification.mjs'
import { inspectSecrets } from './gates/secrets.mjs'
import { inspectPr } from './gates/pr.mjs'
import * as completion from './gates/completion.mjs'
import { resolve } from 'node:path'
import * as shell from './shell.mjs'
import { isGitSegment, parseShell } from './shell.mjs'
import { defaultGit } from './git.mjs'

const allow = { decision: 'allow', gate: null, reason: null }
const deny = (gate, reason) => ({ decision: 'deny', gate, reason })

// New pre-tool gates are OFF unless the config explicitly enables them; completion runs on Stop only.
const optIn = [
  ['secrets', inspectSecrets],
  ['pr', inspectPr],
]

// completion may be limited to some hosts with safety.completion.hosts (absent = every host).
function enabledFor(key, event, safety) {
  const policy = safety?.[key]
  if (policy?.enabled !== true) return false
  if (key === 'completion' && Array.isArray(policy.hosts)) return policy.hosts.includes(event.host)
  return true
}

function optInGates(event, config, git) {
  for (const [key, inspect] of optIn) {
    if (!enabledFor(key, event, config.value.safety)) continue
    const reason = inspect(event, config, git)
    if (reason) return deny(key, reason)
  }
  return null
}

const mutatingGit = new Set(['commit', 'push', 'merge', 'rebase', 'reset', 'cherry-pick', 'revert', 'pull', 'tag', 'checkout', 'switch', 'stash', 'am'])

// Any `gh pr ...` counts, including `gh -R o/r pr create`. shell.isGhPrCreate understands the global
// flags; until a shell.mjs that takes argv ships, fall back to treating a bare `pr` word as a hit.
function isGhPr(argv) {
  if (typeof shell.isGhPrCreate === 'function' && shell.isGhPrCreate(argv)) return true
  return argv.slice(1).includes('pr')
}

const patchTarget = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+?)\s*$/gm

/** Every file a patch touches (including `*** Move to:` targets), resolved against cwd. */
export function patchFilePaths(text, cwd) {
  const raw = typeof text === 'string' ? text : ''
  const found = typeof shell.patchPaths === 'function' ? shell.patchPaths(raw) : [...raw.matchAll(patchTarget)].map((m) => m[1])
  return [...new Set(found)].map((file) => resolve(cwd ?? '.', file))
}

// A config that exists but cannot be parsed must not silently disable the guards: refuse
// everything that changes git state or touches pull requests until it is fixed.
function malformedConfigReason(event, config) {
  const { segments } = parseShell(event.input?.command, { cwd: event.cwd || event.directory })
  const blocked = segments.some((seg) => {
    if (seg.prog === 'gh' && isGhPr(seg.argv)) return true
    if (!isGitSegment(seg)) return false
    if (mutatingGit.has(seg.git.sub)) return true
    return seg.git.sub === 'branch' && seg.git.args.some((arg) => /^(?:-[dD]|--delete)$/.test(arg) || /^-[a-zA-Z]*[dD]/.test(arg))
  })
  return blocked
    ? `DFWSC configuration ${config.path ?? '.dfwsc/config.json'} is malformed; mutating git commands and gh pr commands are blocked until it is fixed.`
    : null
}

/**
 * Normalized event: { kind: 'shell' | 'tool', tool, input, cwd, directory }.
 * Returns { decision: 'allow' | 'deny', gate, reason }.
 */
export function evaluate(event, { config = { content: null, value: {} }, git = defaultGit } = {}) {
  const safety = config.value.safety
  const { directory } = event

  if (event.phase === 'session-start') {
    // Records the baseline for the completion gate; never blocks.
    if (enabledFor('completion', event, safety) && typeof completion.snapshotCompletion === 'function') {
      completion.snapshotCompletion(event, config, git)
    }
    return allow
  }

  if (event.phase === 'stop') {
    if (!enabledFor('completion', event, safety)) return allow
    const reason = completion.inspectCompletion(event, config, git)
    return reason ? { decision: 'block', gate: 'completion', reason } : allow
  }

  if (event.kind === 'shell') {
    const command = event.input?.command
    const violation = inspectCommand(command, { cwd: event.cwd || event.directory, git, protectedBranches: safety?.protectedBranches })
    if (violation) return deny(violation.id, violation.message)
    if (config.malformed) {
      const reason = malformedConfigReason(event, config)
      if (reason) return deny('config', reason)
    }

    if (safety?.publicText?.enabled === true) {
      const textViolation = inspectPublicText(command, safety.publicText)
      if (textViolation) return deny('public-text', `Public Git text contains ${textViolation}.`)
    }

    const worktree = inspectWorktreeShell(event, config, git)
    if (worktree) return deny('worktree', worktree)

    const verification = inspectVerification(event, config, git)
    if (verification) return deny('verification', verification)

    return optInGates(event, config, git) ?? allow
  }

  if (safety?.sharedDatabase?.enabled === true) {
    const sqlViolation = inspectSharedDatabase(event.tool, event.input, safety.sharedDatabase)
    if (sqlViolation) return deny('shared-database', `SQL blocked: ${sqlViolation}.`)
  }

  const subagentViolation = inspectSubagent(event.tool, event.input, safety?.subagents)
  if (subagentViolation) return deny('subagent', `${subagentViolation}.`)

  const readViolation = inspectRead(event.tool, event.input, safety?.readLimits, directory)
  if (readViolation) return deny('read-limit', `${readViolation}. Add a bounded read limit.`)

  const edit = inspectWorktreeEdit(event, config, git)
  if (edit) return deny('worktree', edit)

  return optInGates(event, config, git) ?? allow
}

export {
  inspectCommand,
  inspectPublicText,
  inspectRead,
  inspectSharedDatabase,
  inspectSubagent,
}
export { isPrimaryCheckout, worktreeIdentity, verificationStatus } from './git.mjs'
