import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { hash } from './config.mjs'
import { pushState } from './git-state.mjs'
import { receiptStatus } from './evidence.mjs'

function git(directory, args) {
  return spawnSync('git', args, {
    cwd: directory,
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
    // Deterministic (English) stderr for the stderr-based detection below.
    env: { ...process.env, LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' },
  })
}

/**
 * Probe all identity fields used by mutating-worktree gates in one place.
 * null means Git could not provide a complete, trustworthy identity.
 */
export function worktreeIdentity(directory) {
  try {
    const root = realpathSync(git(directory, ['rev-parse', '--show-toplevel']).stdout.trim())
    const gitDir = realpathSync(git(directory, ['rev-parse', '--path-format=absolute', '--absolute-git-dir']).stdout.trim())
    const commonDir = realpathSync(git(directory, ['rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim())
    const branchResult = git(directory, ['symbolic-ref', '--short', '-q', 'HEAD'])
    const headResult = git(directory, ['rev-parse', 'HEAD'])
    if (!root || !gitDir || !commonDir) return null
    const branch = branchResult.status === 0 ? branchResult.stdout.trim() : null
    if (branchResult.status === 0 && !branch) return null
    const head = headResult.status === 0 ? headResult.stdout.trim() : null
    if (head !== null && !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(head)) return null
    if (head === null && branch === null) return null
    return { root, worktreePath: root, gitDir, commonDir, branch, head }
  } catch {
    return null
  }
}

/** true: primary checkout; false: linked worktree; null: git could not tell (treat as unresolved). */
export function isPrimaryCheckout(directory) {
  const identity = worktreeIdentity(directory)
  return identity ? identity.gitDir === identity.commonDir : null
}

export function verificationStatus(directory, configContent) {
  if (!configContent) return { ok: false, reason: 'DFWSC configuration is missing.' }
  const head = git(directory, ['rev-parse', 'HEAD'])
  const status = git(directory, ['status', '--porcelain', '--untracked-files=all'])
  if (head.status !== 0 || status.status !== 0) return { ok: false, reason: 'Git state could not be inspected.' }
  if (status.stdout.trim()) return { ok: false, reason: 'The working tree is not clean.' }

  const path = git(directory, ['rev-parse', '--path-format=absolute', '--git-path', 'dfwsc-verification.json'])
  if (path.status !== 0 || !existsSync(path.stdout.trim())) {
    return { ok: false, reason: 'No verification stamp exists.' }
  }
  try {
    const stamp = JSON.parse(readFileSync(path.stdout.trim(), 'utf8'))
    if (![1, 2].includes(stamp.schemaVersion)) return { ok: false, reason: 'The verification stamp is incompatible.' }
    if ((stamp.schemaVersion === 2 || stamp.mode !== undefined) && stamp.mode !== 'publication') return { ok: false, reason: 'The verification stamp is incompatible.' }
    if (stamp.head !== head.stdout.trim()) return { ok: false, reason: 'The current commit has not been verified.' }
    if (stamp.configHash !== hash(configContent)) return { ok: false, reason: 'Verification configuration changed after the last check.' }
    if (stamp.schemaVersion === 2 || stamp.mode === 'publication') return receiptStatus(directory, configContent, 'publication')
    return { ok: true, reason: `Verified at ${stamp.verifiedAt}.` }
  } catch {
    return { ok: false, reason: 'The verification stamp is invalid.' }
  }
}

/** Short name of the checked-out branch; null for a detached HEAD or when git cannot tell. */
export function currentBranch(directory) {
  const r = git(directory, ['symbolic-ref', '--short', '-q', 'HEAD'])
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null
}

/** true: inside a git repository; false: definitely not a repository; null: git failed for another reason. */
export function isInsideRepo(directory) {
  const r = git(directory, ['rev-parse', '--git-dir'])
  if (r.status === 0) return true
  if (r.error) return null
  return /not a git repository/i.test(r.stderr ?? '') ? false : null
}

/**
 * Default branch of a remote (the target of refs/remotes/<remote>/HEAD).
 * Returns null when the ref is unset; throws when git itself fails (spawn error, timeout, other failure).
 */
export function defaultBranch(directory, remote) {
  const r = git(directory, ['symbolic-ref', '-q', `refs/remotes/${remote}/HEAD`])
  if (r.error) throw new Error(`git could not run (${r.error.code ?? r.error.message})`)
  if (r.status === null) throw new Error(`git was terminated (${r.signal ?? 'unknown signal'})`)
  // 1: ref unset; 128 "not a git repository": nothing to push from, git push itself will fail.
  if (r.status === 1 || (r.status === 128 && /not a git repository/i.test(r.stderr ?? ''))) return null
  if (r.status !== 0) throw new Error(`git exited ${r.status}: ${(r.stderr ?? '').trim().split('\n')[0]}`)
  const prefix = `refs/remotes/${remote}/`
  const name = r.stdout.trim()
  return name.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : null
}

/** Remote a push of `branch` goes to: pushRemote, remote.pushDefault, branch remote, then origin. */
export function pushRemote(directory, branch) {
  return pushState(directory, branch ?? '', { fallbackOrigin: true }).remote ?? 'origin'
}

// Injectable git probes used by the core.
export const defaultGit = { isPrimaryCheckout, worktreeIdentity, isInsideRepo, verificationStatus, currentBranch, defaultBranch, pushRemote }
