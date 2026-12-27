import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { parseShell, patchPaths } from '../shell.mjs'

const mutatingSubs = new Set(['add', 'am', 'apply', 'branch', 'checkout', 'cherry-pick', 'clean', 'commit', 'merge', 'mv', 'pull', 'push', 'rebase', 'ref', 'reset', 'restore', 'revert', 'rm', 'stash', 'switch', 'tag', 'update-index'])
// Subcommands that never change refs, the index or the working tree. `archive` and `format-patch` only
// write the files they are told to (`-o`), `fsck` only without `--lost-found`; `symbolic-ref`, `reflog`,
// `submodule` and `notes` are read-only only in the forms judged in isMutating.
const readOnlySubs = new Set([
  'archive', 'blame', 'cat-file', 'check-attr', 'check-ignore', 'check-mailmap', 'check-ref-format', 'cherry', 'count-objects',
  'describe', 'diff', 'diff-files', 'diff-index', 'diff-tree', 'fetch', 'for-each-ref', 'format-patch', 'fsck', 'get-tar-commit-id',
  'grep', 'help', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'merge-base', 'merge-tree', 'name-rev', 'notes', 'range-diff',
  'reflog', 'remote', 'rev-list', 'rev-parse', 'shortlog', 'show', 'show-branch', 'show-index', 'show-ref', 'status', 'submodule',
  'symbolic-ref', 'var', 'verify-commit', 'verify-tag', 'version', 'whatchanged',
])
const worktreeSubs = new Set(['add', 'move', 'remove', 'repair', 'prune', 'lock', 'unlock'])
const editTools = ['edit', 'write', 'patch']

const PRIMARY = 'Mutating Git commands must run in a linked worktree.'
const UNRESOLVED = 'Mutating Git commands need a resolvable working directory (cwd is missing or a cd/-C target is dynamic); they must run in a linked worktree.'
export const UNPARSED = 'The safety guard cannot fully parse how this command runs git (unknown wrapper, alias, escaped or dynamic command word, or a script fed to a shell); run the git command plainly from the target directory, for example: cd /path/to/worktree && git commit -m "..."'
const EDIT_PRIMARY = 'File edits must run in a linked worktree.'
const EDIT_UNRESOLVED = 'File edits need a resolvable directory inside a git worktree; they must run in a linked worktree.'

export function isMutating(seg) {
  if (!seg.git) return false
  if (seg.git.sub === 'config') {
    const args = seg.git.args
    const values = args.filter((a) => !a.startsWith('-'))
    if (args.some((a) => ['--add', '--unset', '--unset-all', '--rename-section', '--remove-section', '--replace-all', '--edit', '-e'].includes(a))) return true
    if (args.some((a) => ['--get', '--get-all', '--get-regexp', '--list', '--show-origin', '--show-scope', '--name-only'].includes(a))) return false
    // `git config user.name` reads; a second positional value writes.
    return values.length > 1
  }
  if (seg.git.sub === 'worktree') return worktreeSubs.has(seg.git.args.find((a) => !a.startsWith('-')))
  if (seg.git.sub === 'symbolic-ref') {
    const args = seg.git.args
    return args.some((a) => a === '-d' || a === '--delete') || args.filter((a) => !a.startsWith('-')).length > 1
  }
  if (seg.git.sub === 'reflog') return ['expire', 'delete'].includes(seg.git.args.find((a) => !a.startsWith('-')))
  if (seg.git.sub === 'submodule') return !['status', 'summary', undefined].includes(seg.git.args.find((a) => !a.startsWith('-')))
  if (seg.git.sub === 'notes') return !['list', 'show', undefined].includes(seg.git.args.find((a) => !a.startsWith('-')))
  if (seg.git.sub === 'fsck') return seg.git.args.includes('--lost-found')
  if (seg.git.sub === 'remote') return ['add', 'remove', 'rm', 'rename', 'set-head', 'set-branches', 'set-url', 'prune', 'update'].includes(seg.git.args.find((a) => !a.startsWith('-')))
  if (mutatingSubs.has(seg.git.sub)) return true
  return Boolean(seg.git.sub && !readOnlySubs.has(seg.git.sub))
}

function identityFor(git, directory) {
  if (typeof git.worktreeIdentity === 'function') return git.worktreeIdentity(directory)
  const primary = git.isPrimaryCheckout(directory)
  if (primary === null) return null
  const root = realpathOrNull(directory) ?? resolve(directory)
  return { root, worktreePath: root, gitDir: primary ? 'common/.git' : 'linked/.git', commonDir: 'common/.git', branch: primary ? 'main' : (git.currentBranch?.(directory) ?? 'feature'), head: 'unknown' }
}
function lstatOrNull(path) { try { return lstatSync(path) } catch { return null } }
function realpathOrNull(path) { try { return realpathSync(path) } catch { return null } }
function sameIdentity(a, b) {
  if (!a || !b || a.commonDir !== b.commonDir) return false
  return b.gitDir === b.commonDir ? true : a.root === b.root
}
function isDefaultBranch(branch) { return branch === 'main' || branch === 'master' }

// Realpath of the nearest existing ancestor plus the not-yet-created tail, so a
// symlinked project path compares equal to the realpath-based `allowed` directory.
function realDestination(path) {
  const tail = []
  let current = path
  while (true) {
    const real = realpathOrNull(current)
    if (real) return resolve(real, ...tail)
    const parent = dirname(current)
    if (parent === current) return path
    tail.unshift(current.slice(parent.length).replace(/^[\\/]+/, ''))
    current = parent
  }
}

function constrainedWorktreeAdd(seg, identity) {
  if (!identity || !seg.git || seg.git.sub !== 'worktree' || !seg.git.args.includes('add')) return true
  const args = seg.git.args.slice(seg.git.args.indexOf('add') + 1)
  const values = []
  const takesValue = new Set(['-b', '-B', '--branch', '--reason'])
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (takesValue.has(arg)) { i += 1; continue }
    if (arg.startsWith('-')) continue
    values.push(arg)
  }
  if (values.length < 1 || values.length > 2) return false
  const raw = values[0]
  if (!raw || raw.includes('$') || raw.includes('`') || raw.includes('\\')) return false
  const allowed = resolve(dirname(identity.commonDir), 'worktrees')
  const destination = realDestination(resolve(seg.dir, raw))
  const rel = relative(allowed, destination)
  const inGit = (dir) => { const r = relative(dir, destination); return r === '' || (r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r)) }
  return Boolean(rel && !rel.includes(sep) && rel !== '..' && !rel.startsWith(`..${sep}`)
    && !inGit(identity.commonDir) && !inGit(identity.gitDir))
}

export function inspectWorktreeShell(event, config, git) {
  const { directory } = event
  if (!directory || config.value.safety?.requireLinkedWorktree !== true) return null
  const expected = identityFor(git, directory)
  const { segments } = parseShell(event.input?.command, { cwd: event.cwd })
  for (const seg of segments) {
    if (seg.git && !seg.opaque) {
      if (seg.git.dynamicSub || (seg.unresolved && isMutating(seg)) || (seg.unresolved && seg.git.sub)) return UNPARSED
      if (!isMutating(seg)) continue
      if (seg.dir == null) return UNRESOLVED
      const actual = identityFor(git, seg.dir)
      if (!actual) return UNRESOLVED
      if (expected && !sameIdentity(actual, expected)) return UNRESOLVED
      if (actual.gitDir === actual.commonDir || isDefaultBranch(actual.branch)) {
        if (seg.git.sub === 'worktree' && seg.git.args.find((a) => !a.startsWith('-')) === 'add' && constrainedWorktreeAdd(seg, actual)) continue
        return PRIMARY
      }
      if (!constrainedWorktreeAdd(seg, actual)) return 'git worktree add is allowed only to a literal child path under the primary repository worktrees directory.'
    } else if ((seg.unresolved || seg.opaque) && /\bgit\b/i.test(seg.text)) {
      return UNPARSED
    }
  }
  return null
}

function safeTarget(path) {
  let current = resolve(path)
  while (true) {
    try {
      const stat = lstatSync(current)
      if (stat.isSymbolicLink()) return null
      if (stat.isDirectory() || stat.isFile()) break
    } catch (error) {
      if (error.code !== 'ENOENT') return null
    }
    if (dirname(current) === current) break
    current = dirname(current)
  }
  const real = realpathOrNull(current)
  if (!real) return null
  return real
}
export function inspectWorktreeEdit(event, config, git) {
  const { directory } = event
  if (!directory || config.value.safety?.requireLinkedWorktree !== true || !editTools.includes(event.tool)) return null
  const input = event.input ?? {}
  const base = event.cwd || directory
  const named = [...(Array.isArray(input.paths) ? input.paths : []), input.path, input.filePath, ...patchPaths(input.patchText ?? input.patch)].filter((p) => typeof p === 'string' && p)
  const targets = named.length ? [...new Set(named.map((p) => resolve(base, p)))] : event.cwd ? [event.cwd] : []
  if (!targets.length) return 'File edits need a resolvable working directory; they must run in a linked worktree.'
  const expected = identityFor(git, directory)
  for (let path of targets) {
    if (lstatOrNull(path)?.isSymbolicLink()) {
      // A symlink is judged by where it lives and where it resolves: both must be the same linked worktree.
      const real = realpathOrNull(path)
      const resolvedInfo = real && lstatOrNull(real)
      if (!resolvedInfo) return EDIT_UNRESOLVED
      const lexical = realpathOrNull(dirname(path))
      const from = lexical && identityFor(git, lexical)
      const to = identityFor(git, resolvedInfo.isDirectory() ? real : dirname(real))
      if (!from || !to) return EDIT_UNRESOLVED
      if (from.gitDir === from.commonDir || isDefaultBranch(from.branch)) return EDIT_PRIMARY
      if (from.commonDir !== to.commonDir || from.root !== to.root) return to.gitDir === to.commonDir ? EDIT_PRIMARY : EDIT_UNRESOLVED
      path = real
    }
    const target = !existsSync(path) && typeof git.worktreeIdentity !== 'function'
      ? resolve(path)
      : safeTarget(path)
    if (!target) return EDIT_UNRESOLVED
    const parent = typeof git.worktreeIdentity !== 'function' && named.length && !existsSync(path)
      ? dirname(target)
      : existsSync(path) && !lstatSync(path).isDirectory() ? dirname(target) : target
    const actual = identityFor(git, parent)
    if (!actual) {
      const inside = typeof git.isInsideRepo === 'function' ? git.isInsideRepo(parent) : null
      if (inside === false) continue
      return EDIT_UNRESOLVED
    }
    if (expected && !sameIdentity(actual, expected)) return EDIT_UNRESOLVED
    if (actual.gitDir === actual.commonDir || isDefaultBranch(actual.branch)) return EDIT_PRIMARY
  }
  return null
}
