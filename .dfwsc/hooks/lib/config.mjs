import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { validateConfig } from './validate-config.mjs'

export const hash = (content) => createHash('sha256').update(content).digest('hex')

function gitPath(cwd, ...args) {
  try {
    const result = spawnSync('git', ['rev-parse', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    })
    return result.status === 0 ? result.stdout.trim() || null : null
  } catch {
    return null
  }
}

const gitToplevel = (cwd) => gitPath(cwd, '--show-toplevel')

// Root of the main worktree: the parent of the shared git dir (same for every linked worktree).
// Only a common dir named `.git` implies that layout; bare repos and submodule git dirs get no fallback.
function mainWorktreeRoot(cwd) {
  const common = gitPath(cwd, '--path-format=absolute', '--git-common-dir')
  return common && basename(common) === '.git' ? dirname(common) : null
}

function readConfig(directory) {
  const content = readFileSync(join(directory, '.dfwsc/config.json'))
  const path = join(directory, '.dfwsc/config.json')
  const value = JSON.parse(content.toString('utf8').replace(/^\uFEFF/, ''))
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('config root is not an object')
  const validation = validateConfig(value)
  // Invalid delegation alone does not make the config malformed: it only denies delegation requests
  // (resolveConfigDelegation re-checks the value) and must not block unrelated git/gh gates.
  const otherErrors = validation.errors.filter(error => !validation.delegationErrors.includes(error))
  if (otherErrors.length) return { content, value, path, malformed: true, errors: validation.errors }
  return validation.delegationErrors.length ? { content, value, path, delegationErrors: validation.delegationErrors } : { content, value, path }
}

/**
 * Resolves .dfwsc/config.json from the git toplevel of `cwd` first (linked worktrees and
 * monorepo subdirectories), then the main worktree root (an uncommitted config only exists
 * there), then `directory` (the project root).
 * `malformed` is true when a config file exists but cannot be parsed; `path` names it.
 */
export function loadConfig(directory, cwd) {
  const candidates = [...new Set([cwd ? gitToplevel(cwd) : null, cwd ? mainWorktreeRoot(cwd) : null, directory].filter(Boolean))]
  // First existing candidate wins, malformed or not: a broken config is never shadowed by a later valid one.
  for (const candidate of candidates) {
    try {
      return readConfig(candidate)
    } catch (error) {
      if (error?.code !== 'ENOENT') return { content: null, value: {}, malformed: true, path: join(candidate, '.dfwsc/config.json') }
    }
  }
  return { content: null, value: {} }
}
